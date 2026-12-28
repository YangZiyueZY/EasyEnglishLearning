import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AI_STUDY_OPTION_COUNT, AI_STUDY_QUESTION_COUNT } from "@easily/shared";
import { ApiError, api } from "../api/client";
import type { AiStudyQuestion, AiStudySnapshot } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { Glyph } from "../components/Glyph";
import {
  errorMessage,
  getProviderDef,
  isProviderId,
  loadSiteAiDefaults,
  readAiConfig,
  requestAiStudyText,
  subscribeAiConfig,
  summarizeLocalStudyRuntime,
  type LocalStudyRuntimeSummary,
  type SiteAiDefaults,
} from "../ai";

const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F"];
const INVALID_OUTPUT_CODE = "AI_STUDY_INVALID_OUTPUT";
const NO_STUDY_WORDS_CODE = "NO_STUDY_WORDS";
const SITE_AI_NOT_CONFIGURED_CODE = "AI_DEFAULT_NOT_CONFIGURED";

interface GenerationFailure {
  message: string;
  showStudyLink: boolean;
}

export interface PassageSegment {
  text: string;
  highlighted: boolean;
}

/** 把短文切成文本片段：仅把完整单词形式出现的今日目标词标红，保留原空格、标点与换行。 */
export function splitPassageByWords(passage: string, headwords: readonly string[]): PassageSegment[] {
  if (!passage) return [];
  const targets = Array.from(new Set(headwords.map((word) => (word ?? "").trim()).filter(Boolean)))
    .sort((a, b) => b.length - a.length);
  if (targets.length === 0) return [{ text: passage, highlighted: false }];
  const lowerTargets = targets.map((target) => target.toLowerCase());
  const lowerPassage = passage.toLowerCase();
  const isWordChar = (char: string | undefined) => !!char && /[A-Za-z0-9]/.test(char);
  const segments: PassageSegment[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      segments.push({ text: buffer, highlighted: false });
      buffer = "";
    }
  };
  let index = 0;
  while (index < passage.length) {
    let matched = -1;
    if (!isWordChar(passage[index - 1])) {
      for (let t = 0; t < lowerTargets.length; t += 1) {
        const target = lowerTargets[t];
        if (lowerPassage.startsWith(target, index) && !isWordChar(passage[index + target.length])) {
          matched = t;
          break;
        }
      }
    }
    if (matched >= 0) {
      const length = lowerTargets[matched].length;
      flush();
      segments.push({ text: passage.slice(index, index + length), highlighted: true });
      index += length;
    } else {
      buffer += passage[index];
      index += 1;
    }
  }
  flush();
  return segments;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "未记录";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未记录";
  const pad = (n: number) => String(n).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

function providerLabel(providerId: string | null | undefined): string {
  if (!providerId) return "未记录";
  try {
    return isProviderId(providerId) ? getProviderDef(providerId).name : providerId;
  } catch {
    return providerId;
  }
}

function sourceLabel(source: "local" | "site"): string {
  return source === "local" ? "本地 AI · 浏览器直连" : "站点默认 AI · 服务端代理";
}

function siteDefaultsLabel(defaults: SiteAiDefaults | null): string {
  if (!defaults) return "检查中…";
  if (!defaults.available || !defaults.providerId || !defaults.model) return "不可用";
  return providerLabel(defaults.providerId) + " · " + defaults.model;
}

function answerLetter(index: number): string {
  return Number.isInteger(index) && index >= 0 && index < OPTION_LETTERS.length ? OPTION_LETTERS[index] : "?";
}

function describeSiteGenerationError(err: unknown): { message: string; noStudyWords: boolean } {
  if (err instanceof ApiError) {
    if (err.code === SITE_AI_NOT_CONFIGURED_CODE) {
      return {
        message: "站点默认 AI 未启用或配置不完整。请先在 AI 设置中配置本地 AI，或联系管理员启用站点默认 AI。",
        noStudyWords: false,
      };
    }
    if (err.code === NO_STUDY_WORDS_CODE) {
      return { message: "今天还没有筛词中标记为“不认识”的词，请先到学习页完成筛词。", noStudyWords: true };
    }
    return { message: err.message || "生成失败，请稍后重试。", noStudyWords: false };
  }
  return { message: errorMessage(err, "生成失败，请稍后重试。"), noStudyWords: false };
}

function isCorrectOption(question: AiStudyQuestion, selected: number | undefined): boolean {
  return selected !== undefined && selected === question.answerIndex;
}

export function AiStudyPage() {
  const { settings, banks, loading: authLoading } = useAuth();
  const bankId = settings?.currentBankId ?? banks[0]?.id ?? null;

  const [snapshot, setSnapshot] = useState<AiStudySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [localRuntime, setLocalRuntime] = useState<LocalStudyRuntimeSummary>(() => summarizeLocalStudyRuntime());
  const [siteDefaults, setSiteDefaults] = useState<SiteAiDefaults | null>(null);

  const [generating, setGenerating] = useState(false);
  const [generationStep, setGenerationStep] = useState<string | null>(null);
  const [generationError, setGenerationError] = useState<GenerationFailure | null>(null);
  const [generationNote, setGenerationNote] = useState<string | null>(null);

  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [submitted, setSubmitted] = useState(false);

  const mountedRef = useRef(true);
  const generatingRef = useRef(false);
  const genSeqRef = useRef(0);
  const bankIdRef = useRef<number | null>(bankId);
  bankIdRef.current = bankId;
  const scoreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genSeqRef.current += 1;
    };
  }, []);

  // 本地 AI 配置变化（本页或其它标签页）时刷新状态。
  useEffect(() => {
    setLocalRuntime(summarizeLocalStudyRuntime());
    return subscribeAiConfig((config) => setLocalRuntime(summarizeLocalStudyRuntime(config)));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadSiteAiDefaults().then((defaults) => {
      if (!cancelled) setSiteDefaults(defaults);
    });
    return () => { cancelled = true; };
  }, []);

  // 跟随当前词库加载今日词与已保存内容；切换词库时重置作答与生成状态。
  useEffect(() => {
    if (bankId === null) {
      setSnapshot(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    genSeqRef.current += 1;
    generatingRef.current = false;
    setGenerating(false);
    setGenerationStep(null);
    setGenerationError(null);
    setGenerationNote(null);
    setSnapshot(null);
    setAnswers({});
    setSubmitted(false);
    setLoading(true);
    setLoadError(null);
    api.getAiStudy(bankId)
      .then((data) => { if (!cancelled) setSnapshot(data); })
      .catch((err) => { if (!cancelled) setLoadError(errorMessage(err, "加载 AI 助学内容失败，请稍后重试。")); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, reloadTick]);

  // 只在快照属于当前词库时展示，避免切换词库瞬间显示上一本词库的内容。
  const visibleSnapshot = snapshot && snapshot.bankId === bankId ? snapshot : null;
  const words = visibleSnapshot?.words ?? [];
  const saved = visibleSnapshot?.saved ?? null;
  const questions = saved?.content.questions ?? [];
  const passage = saved?.content.passage ?? "";
  const answeredCount = questions.reduce((count, _question, index) => count + (answers[index] === undefined ? 0 : 1), 0);
  const allAnswered = questions.length > 0 && answeredCount === questions.length;
  const score = submitted
    ? questions.reduce((count, question, index) => count + (isCorrectOption(question, answers[index]) ? 1 : 0), 0)
    : 0;

  const passageTargets = useMemo(() => {
    if (!saved) return words.map((word) => word.headword);
    const byId = new Map(words.map((word) => [word.id, word.headword]));
    const fromSaved = saved.wordIds
      .map((id) => byId.get(id))
      .filter((headword): headword is string => !!headword);
    return fromSaved.length > 0 ? fromSaved : words.map((word) => word.headword);
  }, [saved, words]);

  const passageSegments = useMemo(() => splitPassageByWords(passage, passageTargets), [passage, passageTargets]);

  const missingSavedWords = useMemo(() => {
    if (!saved) return [];
    const savedIds = new Set(saved.wordIds);
    return words.filter((word) => !savedIds.has(word.id));
  }, [saved, words]);

  // 新生成内容（generatedAt 变化）时清空作答；首次载入（此前没有内容）时作答本来就是空的，
  // 不再额外重置，避免刚显示题目时用户的第一次点选被这个 effect 清掉。
  const contentKey = saved ? [saved.generatedAt, saved.source, saved.wordIds.join(",")].join("|") : "";
  const previousContentKeyRef = useRef(contentKey);
  useEffect(() => {
    const previous = previousContentKeyRef.current;
    previousContentKeyRef.current = contentKey;
    if (!previous || previous === contentKey) return;
    setAnswers({});
    setSubmitted(false);
  }, [contentKey]);

  useEffect(() => {
    if (submitted) scoreRef.current?.focus();
  }, [submitted]);

  async function handleGenerate() {
    if (bankId === null || generatingRef.current) return;
    const generationWords = visibleSnapshot?.words ?? [];
    if (generationWords.length === 0) return;
    generatingRef.current = true;
    const seq = genSeqRef.current + 1;
    genSeqRef.current = seq;
    const activeBankId = bankId;
    setGenerating(true);
    setGenerationError(null);
    setGenerationNote(null);
    const isStale = () => !mountedRef.current || seq !== genSeqRef.current || bankIdRef.current !== activeBankId;
    const runtime = summarizeLocalStudyRuntime(readAiConfig());
    setLocalRuntime(runtime);
    const localProblems: string[] = [];
    let sawNoStudyWords = false;
    let localSaved = false;

    try {
      if (runtime.ready) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (isStale()) return;
          setGenerationStep(
            attempt === 0
              ? "正在通过本地 AI（" + runtime.providerName + " · " + runtime.model + "）生成短文与题目…"
              : "本地 AI 输出未通过校验，正在重试一次…",
          );
          try {
            const generated = await requestAiStudyText(generationWords, { config: readAiConfig() });
            if (isStale()) return;
            setGenerationStep("正在校验并保存本地 AI 的生成结果…");
            const next = await api.saveAiStudy(activeBankId, generated.rawText, generated.providerId, generated.model);
            if (isStale()) return;
            setSnapshot(next);
            setAnswers({});
            setSubmitted(false);
            setGenerationNote(
              "已使用本地 AI（" + providerLabel(generated.providerId) + " · " + generated.model + "）生成并保存今日内容。",
            );
            localSaved = true;
            break;
          } catch (err) {
            if (isStale()) return;
            if (err instanceof ApiError && err.code === INVALID_OUTPUT_CODE) {
              if (attempt === 0) continue;
              localProblems.push(
                "本地 AI 连续两次生成的输出未通过校验（需包含全部今日词的英文短文与 " +
                  AI_STUDY_QUESTION_COUNT +
                  " 道 " +
                  AI_STUDY_OPTION_COUNT +
                  " 选 1 题）",
              );
              break;
            }
            if (err instanceof ApiError && err.code === NO_STUDY_WORDS_CODE) sawNoStudyWords = true;
            localProblems.push(errorMessage(err, "本地 AI 生成失败"));
            break;
          }
        }
      } else {
        localProblems.push("本地 AI 未配置完整（" + (runtime.problems.join("；") || "尚未填写配置") + "）");
      }

      if (!localSaved) {
        if (isStale()) return;
        setGenerationStep("正在使用站点默认 AI 兜底生成短文与题目…");
        try {
          const next = await api.generateAiStudy(activeBankId);
          if (isStale()) return;
          setSnapshot(next);
          setAnswers({});
          setSubmitted(false);
          const localReason = localProblems.join("；");
          setGenerationNote(
            localReason
              ? localReason + "；已自动改用站点默认 AI 生成并保存今日内容。"
              : "已使用站点默认 AI 生成并保存今日内容。",
          );
        } catch (siteErr) {
          if (isStale()) return;
          const siteFailure = describeSiteGenerationError(siteErr);
          const localReason = localProblems.length > 0 ? "本地 AI：" + localProblems.join("；") + "。" : "";
          setGenerationError({
            message: localReason + "站点默认 AI：" + siteFailure.message,
            showStudyLink: sawNoStudyWords || siteFailure.noStudyWords,
          });
        }
      }
    } finally {
      if (!isStale()) {
        generatingRef.current = false;
        setGenerating(false);
        setGenerationStep(null);
      }
    }
  }

  function handleSelectOption(questionIndex: number, optionIndex: number) {
    if (submitted) return;
    setAnswers((prev) => ({ ...prev, [questionIndex]: optionIndex }));
  }

  function handleSubmit() {
    if (submitted || !allAnswered) return;
    setSubmitted(true);
  }

  function handleResetQuiz() {
    setAnswers({});
    setSubmitted(false);
  }

  const heading = (
    <header className="page-heading">
      <div>
        <div className="eyebrow">// AI STUDY</div>
        <h1 className="page-heading__title">AI 助学</h1>
        <p className="page-heading__desc">
          用今天筛词时不认识的词，生成一篇英文短文和 {AI_STUDY_QUESTION_COUNT} 道选择题；先读后答，提交后查看得分、正确答案与中文解析。
        </p>
      </div>
      <div className="page-heading__actions">
        <Link to="/wordbooks/ai" className="btn btn--ghost btn--sm">
          <Glyph name="sliders" size={16} /> AI 设置
        </Link>
      </div>
    </header>
  );

  const loadingView = (
    <div className="page-loading" role="status" aria-live="polite">
      <span className="skeleton-line" />
      <span className="skeleton-line skeleton-line--short" />
      <p>正在读取今日筛词与 AI 助学内容…</p>
    </div>
  );

  if (!authLoading && bankId === null) {
    return (
      <div className="page page--ai-study">
        {heading}
        <div className="panel empty-panel">
          <div className="eyebrow">// NO WORDBOOK</div>
          <h2>还没有可用词库</h2>
          <p>请先到词库中心下载或创建词库。AI 助学会使用当前词库今天筛词时标记为“不认识”的词。</p>
          <div className="empty-panel__actions">
            <Link to="/wordbooks" className="btn btn--primary"><Glyph name="library" size={16} /> 去词库中心</Link>
          </div>
        </div>
      </div>
    );
  }

  if (authLoading || loading) {
    return (
      <div className="page page--ai-study">
        {heading}
        {loadingView}
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="page page--ai-study">
        {heading}
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// LOAD ERROR</div>
          <h2>无法读取今日 AI 助学内容</h2>
          <p>{loadError}</p>
          <div className="empty-panel__actions">
            <button type="button" className="btn btn--primary" onClick={() => setReloadTick((tick) => tick + 1)}>
              <Glyph name="refresh" size={16} /> 重试
            </button>
            <Link to="/learn" className="btn btn--secondary">返回学习</Link>
          </div>
        </div>
      </div>
    );
  }

  if (!visibleSnapshot) {
    return (
      <div className="page page--ai-study">
        {heading}
        {loadingView}
      </div>
    );
  }

  if (visibleSnapshot.words.length === 0) {
    return (
      <div className="page page--ai-study">
        {heading}
        <div className="panel empty-panel ai-study-empty">
          <div className="eyebrow">// NO TODAY WORDS</div>
          <h2>今天还没有筛出的新词</h2>
          <p>AI 助学会使用你在“学习”页筛词时标记为“不认识”的词。先完成今天的筛词，再回来生成英文短文与选择题。</p>
          <div className="empty-panel__actions">
            <Link to="/learn" className="btn btn--primary"><Glyph name="book" size={16} /> 去学习筛词</Link>
            <button type="button" className="btn btn--secondary" onClick={() => setReloadTick((tick) => tick + 1)}>
              <Glyph name="refresh" size={16} /> 已筛完，刷新
            </button>
          </div>
        </div>
      </div>
    );
  }

  const siteSummary = siteDefaultsLabel(siteDefaults);
  const savedSource = saved ? sourceLabel(saved.source) : "";
  const savedProvider = saved ? providerLabel(saved.providerId) : "";
  const savedModel = saved?.model || "未记录";
  const savedAt = saved ? formatDateTime(saved.generatedAt) : "";

  return (
    <div className="page page--ai-study">
      {heading}

      <div className="ai-study-topline">
        <span className="ai-study-topline__item"><span className="eyebrow">// 日期</span><strong>{visibleSnapshot.date || "今天"}</strong></span>
        <span className="ai-study-topline__item"><span className="eyebrow">// 词库</span><strong>{visibleSnapshot.bankTitle || "当前词库"}</strong></span>
        <span className="ai-study-topline__item"><span className="eyebrow">// 今日词</span><strong>{words.length} 个</strong></span>
      </div>

      <div className="ai-study-layout">
        <aside className="ai-study-side" aria-label="今日词与生成来源">
          <section className="panel ai-study-words" aria-labelledby="ai-study-words-title">
            <header className="panel__head">
              <div>
                <div className="eyebrow">// TODAY WORDS</div>
                <h2 id="ai-study-words-title" className="panel__title">今日词清单</h2>
              </div>
              <span className="badge ai-study-count">{words.length} 词</span>
            </header>
            <p className="field__hint ai-study-words__hint">今天筛词时标记为“不认识”的词；短文会全部覆盖并在正文中红标。</p>
            <ol className="ai-study-wordlist">
              {words.map((word, index) => (
                <li key={word.id} className="ai-study-word">
                  <span className="ai-study-word__index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                  <span className="ai-study-word__body">
                    <span className="ai-study-word__line">
                      <strong className="ai-study-word__head">{word.headword}</strong>
                      {word.pos ? <span className="ai-study-word__pos">{word.pos}</span> : null}
                    </span>
                    <span className="ai-study-word__meaning">{word.meaningZh}</span>
                  </span>
                </li>
              ))}
            </ol>
          </section>

          <section className="panel ai-study-source" aria-labelledby="ai-study-source-title">
            <header className="panel__head">
              <div>
                <div className="eyebrow">// AI ROUTE</div>
                <h2 id="ai-study-source-title" className="panel__title">生成来源</h2>
              </div>
            </header>
            <dl className="kv ai-study-source__kv">
              <div><dt>本地 AI</dt><dd>{localRuntime.ready ? "已就绪 · " + localRuntime.providerName : "未配置完整"}</dd></div>
              <div><dt>本地模型</dt><dd>{localRuntime.ready ? localRuntime.model : "—"}</dd></div>
              <div><dt>站点默认 AI</dt><dd>{siteSummary}</dd></div>
            </dl>
            {!localRuntime.ready && localRuntime.problems.length > 0 ? (
              <p className="field__hint">本地尚缺：{localRuntime.problems.join("；")}。</p>
            ) : null}
            <p className="field__hint">生成时优先使用本地 AI（浏览器直连）；本地未配置或调用失败时，自动改用站点默认 AI 兜底（服务端代理，管理员 Key 不会下发到浏览器）。</p>
          </section>
        </aside>

        <div className="ai-study-main">
          {generating && generationStep ? (
            <div className="ai-study-generating" role="status" aria-live="polite">
              <div className="ai-study-generating__bar" aria-hidden="true" />
              <p>{generationStep}</p>
            </div>
          ) : null}

          {generationError ? (
            <div className="callout callout--warn ai-study-error" role="alert">
              <div>
                <div className="eyebrow">// 生成失败</div>
                <p>{generationError.message}</p>
                <div className="ai-study-actions">
                  <Link to="/wordbooks/ai" className="btn btn--secondary btn--sm">
                    <Glyph name="sliders" size={15} /> 去配置 AI
                  </Link>
                  {generationError.showStudyLink ? (
                    <Link to="/learn" className="btn btn--secondary btn--sm">
                      <Glyph name="book" size={15} /> 去学习筛词
                    </Link>
                  ) : null}
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => void handleGenerate()} disabled={generating}>
                    <Glyph name="refresh" size={15} /> 重试
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {generationNote && !generating ? (
            <div className="callout callout--info ai-study-note" role="status">
              <div>
                <div className="eyebrow">// 生成完成</div>
                <p>{generationNote}</p>
              </div>
            </div>
          ) : null}

          {!saved ? (
            <section className="panel ai-study-generate" aria-labelledby="ai-study-generate-title">
              <div className="eyebrow">// GENERATE TODAY</div>
              <h2 id="ai-study-generate-title" className="panel__title">生成今日短文与 {AI_STUDY_QUESTION_COUNT} 道选择题</h2>
              <p className="ai-study-generate__desc">
                AI 会把左侧 {words.length} 个今日词全部写进一篇英文短文并红标，再出 {AI_STUDY_QUESTION_COUNT} 道 {AI_STUDY_OPTION_COUNT} 选 1 的选择题；提交后可查看得分、正确答案与中文解析。
              </p>
              <ol className="ai-study-steps">
                <li><span className="ai-study-steps__no">01</span><span>生成英文短文与 {AI_STUDY_QUESTION_COUNT} 道选择题，短文覆盖全部今日词。</span></li>
                <li><span className="ai-study-steps__no">02</span><span>完成 {AI_STUDY_QUESTION_COUNT} 道选择题后提交，查看每题对错、正确答案和中文解析。</span></li>
                <li><span className="ai-study-steps__no">03</span><span>按账号与日期保存；重新生成会覆盖今日已保存内容。</span></li>
              </ol>
              <div className="ai-study-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void handleGenerate()}
                  disabled={generating}
                  aria-busy={generating || undefined}
                >
                  <Glyph name="sparkles" size={16} /> {generating ? "正在生成…" : "生成短文与题目"}
                </button>
              </div>
              <p className="field__hint ai-study-generate__hint">
                {localRuntime.ready
                  ? "将优先使用本地 AI（" + localRuntime.providerName + " · " + localRuntime.model + "）；失败时自动改用站点默认 AI。"
                  : "本地 AI 未配置完整，将使用站点默认 AI 兜底生成；也可以先到 AI 设置配置本地 AI。"}
              </p>
            </section>
          ) : (
            <>
              <section className="panel ai-study-passage" aria-labelledby="ai-study-passage-title">
                <header className="panel__head ai-study-passage__head">
                  <div className="ai-study-passage__heading">
                    <div className="eyebrow">// PASSAGE</div>
                    <h2 id="ai-study-passage-title" className="panel__title">今日英文短文</h2>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => void handleGenerate()}
                    disabled={generating}
                    aria-busy={generating || undefined}
                  >
                    <Glyph name="refresh" size={15} /> {generating ? "正在重新生成…" : "重新生成"}
                  </button>
                </header>
                <dl className="ai-study-meta">
                  <div><dt>来源</dt><dd>{savedSource}</dd></div>
                  <div><dt>提供商</dt><dd>{savedProvider}</dd></div>
                  <div><dt>模型</dt><dd>{savedModel}</dd></div>
                  <div><dt>生成时间</dt><dd>{savedAt}</dd></div>
                </dl>
                <p className="field__hint ai-study-overwrite">重新生成会覆盖今日已保存的短文与题目（按账号与日期保存，同一天只保留最新一份）。</p>
                {missingSavedWords.length > 0 ? (
                  <div className="callout callout--info ai-study-missing" role="status">
                    <div>
                      <div className="eyebrow">// WORDS CHANGED</div>
                      <p>
                        今日词清单比上次生成时多了 {missingSavedWords.length} 个词（{missingSavedWords.slice(0, 5).map((word) => word.headword).join("、")}{missingSavedWords.length > 5 ? " 等" : ""}），当前短文未包含它们。点击“重新生成”会覆盖今日内容并覆盖全部今日词。
                      </p>
                    </div>
                  </div>
                ) : null}
                <div className="ai-study-passage__text" lang="en">
                  {passageSegments.map((segment, index) =>
                    segment.highlighted ? (
                      <span key={index} className="ai-study-mark">{segment.text}</span>
                    ) : (
                      <span key={index}>{segment.text}</span>
                    ),
                  )}
                </div>
                <p className="ai-study-legend"><span className="ai-study-mark">红标</span> 为今日目标词。</p>
              </section>

              {questions.length > 0 ? (
                <section className="panel ai-study-quiz" aria-labelledby="ai-study-quiz-title">
                  <header className="panel__head ai-study-quiz__head">
                    <div>
                      <div className="eyebrow">// QUIZ</div>
                      <h2 id="ai-study-quiz-title" className="panel__title">阅读理解 · {questions.length} 道选择题</h2>
                      <p id="ai-study-quiz-hint" className="field__hint" aria-live="polite">
                        {submitted
                          ? "已提交。可查看每题对错、正确答案与中文解析，或点击“重新作答”重做。"
                          : allAnswered
                            ? "已全部作答，可以提交。"
                            : "已完成 " + answeredCount + " / " + questions.length + " 题，全部作答后可提交。"}
                      </p>
                    </div>
                    {!submitted ? (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={handleSubmit}
                        disabled={!allAnswered || generating}
                        aria-describedby="ai-study-quiz-hint"
                      >
                        <Glyph name="check" size={16} /> 提交答案
                      </button>
                    ) : null}
                  </header>

                  {submitted ? (
                    <div className="ai-study-score" role="status" aria-live="polite" tabIndex={-1} ref={scoreRef}>
                      <div>
                        <span className="eyebrow">// SCORE</span>
                        <p className="ai-study-score__value">{score} <span>/ {questions.length}</span></p>
                        <p className="ai-study-score__note">
                          {score === questions.length
                            ? "全部答对"
                            : "答对 " + score + " 题 · 答错 " + (questions.length - score) + " 题"}
                        </p>
                      </div>
                      <button type="button" className="btn btn--secondary btn--sm" onClick={handleResetQuiz}>
                        <Glyph name="refresh" size={15} /> 重新作答
                      </button>
                    </div>
                  ) : null}

                  <div className="ai-study-questions">
                    {questions.map((question, qi) => {
                      const selected = answers[qi];
                      const correct = submitted && isCorrectOption(question, selected);
                      const wrong = submitted && selected !== undefined && selected !== question.answerIndex;
                      const answerText = question.options[question.answerIndex];
                      return (
                        <article key={qi} className={"ai-study-q" + (correct ? " is-correct" : wrong ? " is-wrong" : "")}>
                          <header className="ai-study-q__head">
                            <span className="ai-study-q__no" aria-hidden="true">{String(qi + 1).padStart(2, "0")}</span>
                            <h3 id={"ai-study-q-title-" + qi} className="ai-study-q__question">{question.question}</h3>
                            {submitted ? (
                              <span className={"ai-study-q__result " + (correct ? "is-correct" : "is-wrong")}>
                                {correct ? "回答正确" : "回答错误"}
                              </span>
                            ) : null}
                          </header>
                          <fieldset className="ai-study-q__options" disabled={submitted} aria-labelledby={"ai-study-q-title-" + qi}>
                            <legend className="sr-only">第 {qi + 1} 题选项</legend>
                            {question.options.map((option, oi) => {
                              const optionSelected = selected === oi;
                              const isAnswer = oi === question.answerIndex;
                              const classes = ["ai-study-option"];
                              if (optionSelected) classes.push("is-selected");
                              if (submitted && isAnswer) classes.push("is-correct");
                              if (submitted && optionSelected && !isAnswer) classes.push("is-wrong");
                              let flag = "";
                              if (submitted && isAnswer && optionSelected) flag = "正确答案 · 你的选择";
                              else if (submitted && isAnswer) flag = "正确答案";
                              else if (submitted && optionSelected) flag = "你的选择";
                              return (
                                <label key={oi} className={classes.join(" ")}>
                                  <input
                                    type="radio"
                                    className="sr-only"
                                    name={"ai-study-q-" + qi}
                                    value={oi}
                                    checked={optionSelected}
                                    onChange={() => handleSelectOption(qi, oi)}
                                  />
                                  <span className="ai-study-option__key" aria-hidden="true">{answerLetter(oi)}</span>
                                  <span className="ai-study-option__text">{option}</span>
                                  {flag ? <span className="ai-study-option__flag">{flag}</span> : null}
                                </label>
                              );
                            })}
                          </fieldset>
                          {submitted ? (
                            <div className="ai-study-q__answer">
                              <p><strong>正确答案：</strong>{answerLetter(question.answerIndex)}. {answerText ?? "—"}</p>
                              <p><strong>中文解析：</strong>{question.explanation || "暂无解析。"}</p>
                            </div>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                </section>
              ) : (
                <div className="callout callout--warn ai-study-error" role="status">
                  <div>
                    <div className="eyebrow">// QUIZ MISSING</div>
                    <p>本次保存的内容没有题目，请重新生成。</p>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
