// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiStudyPage, splitPassageByWords } from "../AiStudyPage";
import { AuthProvider, useAuth } from "../../auth/AuthContext";
import { ToastProvider } from "../../components/Toast";
import { api, ApiError } from "../../api/client";
import { AI_CONFIG_STORAGE_KEY } from "../../ai";
import type {
  AiStudyContent,
  AiStudyQuestion,
  AiStudySaved,
  AiStudySnapshot,
  Bank,
  Settings,
  User,
  Word,
} from "../../api/types";

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(),
      updateSettings: vi.fn(),
      getAiStudy: vi.fn(),
      saveAiStudy: vi.fn(),
      generateAiStudy: vi.fn(),
      getAiDefaults: vi.fn(),
    },
  };
});

configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

const USER: User = { id: 1, username: "learner", timezone: "Asia/Shanghai", role: "user" };
const BANKS: Bank[] = [
  { id: 1, slug: "cet4", title: "四级核心", description: "", wordCount: 100 },
  { id: 2, slug: "cet6", title: "六级核心", description: "", wordCount: 200 },
];
const BASE_SETTINGS: Settings = {
  currentBankId: 1,
  audioSource: "auto",
  explainSource: "auto",
  accent: "us",
  theme: "light",
  wordFontScale: "standard",
  customFont: null,
  accentPalette: "valley",
  motionLevel: "standard",
  contourEnabled: true,
};

function word(id: number, headword: string, meaningZh: string, pos = "n."): Word {
  return { id, headword, phoneticUs: null, phoneticUk: null, meaningZh, pos };
}

const WORDS: Word[] = [
  word(11, "apple", "苹果"),
  word(12, "travel", "旅行", "v."),
  word(13, "memory", "记忆"),
];
const PASSAGE = "An apple can travel far in memory.\n\nAPPLE appears again; pineapples do not count as apple.";

function makeQuestion(index: number, answerIndex: number): AiStudyQuestion {
  return {
    question: "Question " + (index + 1) + ": What does the passage say?",
    options: ["Option A" + (index + 1), "Option B" + (index + 1), "Option C" + (index + 1), "Option D" + (index + 1)],
    answerIndex,
    explanation: "解析" + (index + 1),
  };
}
const QUESTIONS: AiStudyQuestion[] = [0, 1, 2, 3, 0].map((answerIndex, index) => makeQuestion(index, answerIndex));
const CONTENT: AiStudyContent = { passage: PASSAGE, questions: QUESTIONS };

function savedFor(overrides: Partial<AiStudySaved> = {}): AiStudySaved {
  return {
    content: CONTENT,
    wordIds: [11, 12, 13],
    source: "local",
    providerId: "deepseek",
    model: "deepseek-chat",
    generatedAt: "2026-12-28T04:30:00.000Z",
    ...overrides,
  };
}

function snapshotFor(overrides: Partial<AiStudySnapshot> = {}): AiStudySnapshot {
  return {
    bankId: 1,
    bankTitle: "四级核心",
    date: "2026-12-28",
    words: WORDS,
    saved: savedFor(),
    ...overrides,
  };
}

function saveLocalAiConfig(): void {
  window.localStorage.setItem(
    AI_CONFIG_STORAGE_KEY,
    JSON.stringify({ activeProvider: "deepseek", profiles: { deepseek: { apiKey: "sk-study", model: "deepseek-chat" } } }),
  );
}

function providerResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

let currentSettings: Settings;

function renderPage() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <AuthProvider>
          <AiStudyPage />
        </AuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

function BankSwitcher() {
  const { updateSettings } = useAuth();
  return (
    <button type="button" onClick={() => void updateSettings({ currentBankId: 2 })}>切换词库</button>
  );
}

function renderPageWithSwitcher() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <AuthProvider>
          <AiStudyPage />
          <BankSwitcher />
        </AuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

async function waitForLoaded() {
  await screen.findByRole("heading", { name: "今日词清单" });
}

beforeEach(() => {
  window.localStorage.clear();
  currentSettings = { ...BASE_SETTINGS };
  vi.mocked(api.me).mockImplementation(async () => ({ user: USER, settings: currentSettings, banks: BANKS }));
  vi.mocked(api.updateSettings).mockImplementation(async (patch) => {
    currentSettings = { ...currentSettings, ...patch };
    return { settings: currentSettings };
  });
  vi.mocked(api.getAiDefaults).mockResolvedValue({ defaults: { available: true, providerId: "openai", model: "gpt-4o-mini" } });
  vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor());
  vi.mocked(api.saveAiStudy).mockReset();
  vi.mocked(api.generateAiStudy).mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("AiStudyPage", () => {
  it("展示今日词、已保存来源/模型/时间、红标短文与 5 道题，初始不可提交", async () => {
    renderPage();
    await waitForLoaded();

    const wordRegion = screen.getByRole("region", { name: "今日词清单" });
    expect(within(wordRegion).getByText("apple")).toBeTruthy();
    expect(within(wordRegion).getByText("苹果")).toBeTruthy();
    expect(within(wordRegion).getByText("travel")).toBeTruthy();
    expect(within(wordRegion).getByText("记忆")).toBeTruthy();
    expect(within(wordRegion).getByText("3 词")).toBeTruthy();

    const passageRegion = screen.getByRole("region", { name: "今日英文短文" });
    const passageText = passageRegion.querySelector(".ai-study-passage__text") as HTMLElement;
    expect(passageText.textContent).toBe(PASSAGE);
    const marks = Array.from(passageText.querySelectorAll(".ai-study-mark")).map((el) => el.textContent);
    expect(marks).toEqual(["apple", "travel", "memory", "APPLE", "apple"]);
    expect(within(passageRegion).getByText("本地 AI · 浏览器直连")).toBeTruthy();
    expect(within(passageRegion).getByText("DeepSeek")).toBeTruthy();
    expect(within(passageRegion).getByText("deepseek-chat")).toBeTruthy();
    expect(within(passageRegion).getByText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)).toBeTruthy();
    expect(within(passageRegion).getByText(/重新生成会覆盖今日已保存/)).toBeTruthy();

    expect(screen.getByRole("heading", { name: "阅读理解 · 5 道选择题" })).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(20);
    const submit = screen.getByRole("button", { name: /提交答案/ }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.getByText(/已完成 0 \/ 5 题/)).toBeTruthy();
  });

  it("短文按 React 文本渲染，不解析 HTML 标签", async () => {
    const htmlPassage = "An apple and <b>bold</b> <script>alert(1)</script> text.\nNext line.";
    vi.mocked(api.getAiStudy).mockResolvedValue(
      snapshotFor({ saved: savedFor({ content: { passage: htmlPassage, questions: QUESTIONS } }) }),
    );
    renderPage();
    await waitForLoaded();
    const passageText = document.querySelector(".ai-study-passage__text") as HTMLElement;
    expect(passageText.textContent).toBe(htmlPassage);
    expect(passageText.querySelector("b")).toBeNull();
    expect(passageText.querySelector("script")).toBeNull();
    const marks = Array.from(passageText.querySelectorAll(".ai-study-mark")).map((el) => el.textContent);
    expect(marks).toEqual(["apple"]);
  });

  it("全部作答后可提交，显示得分、对错、正确答案与中文解析；重新作答不重新加载", async () => {
    renderPage();
    await waitForLoaded();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    fireEvent.click(radios[1]);
    await waitFor(() => expect(radios[1].checked).toBe(true));
    fireEvent.click(radios[0]);
    await waitFor(() => expect(radios[0].checked).toBe(true));
    await waitFor(() => expect(radios[1].checked).toBe(false));
    fireEvent.click(radios[5]);
    fireEvent.click(radios[8]);
    fireEvent.click(radios[15]);
    fireEvent.click(radios[16]);

    const submit = screen.getByRole("button", { name: /提交答案/ }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(screen.getByText("已全部作答，可以提交。")).toBeTruthy();
    fireEvent.click(submit);
    await screen.findByText("答对 4 题 · 答错 1 题");

    const scoreEl = document.querySelector(".ai-study-score__value");
    expect(scoreEl?.textContent?.replace(/\s+/g, " ")).toBe("4 / 5");
    expect(screen.getAllByText("回答正确")).toHaveLength(4);
    expect(screen.getAllByText("回答错误")).toHaveLength(1);
    expect(screen.getAllByText("正确答案：")).toHaveLength(5);
    expect(screen.getAllByText("中文解析：")).toHaveLength(5);
    expect(screen.getAllByText("正确答案 · 你的选择")).toHaveLength(4);
    expect(screen.getByText("正确答案")).toBeTruthy();
    expect(screen.getByText("你的选择")).toBeTruthy();
    const answerBlocks = Array.from(document.querySelectorAll(".ai-study-q__answer"));
    expect(answerBlocks).toHaveLength(5);
    expect(answerBlocks[0].textContent).toContain("正确答案：A. Option A1");
    expect(answerBlocks[0].textContent).toContain("中文解析：解析1");
    expect(answerBlocks[2].textContent).toContain("正确答案：C. Option C3");
    expect((screen.getAllByRole("radio")[0] as HTMLInputElement).closest("fieldset")?.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /重新作答/ }));
    await waitFor(() => {
      expect(screen.queryByText("答对 4 题 · 答错 1 题")).toBeNull();
    });
    const resetRadios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(resetRadios.every((radio) => !radio.checked && !radio.disabled)).toBe(true);
    const submitAgain = screen.getByRole("button", { name: /提交答案/ }) as HTMLButtonElement;
    expect(submitAgain.disabled).toBe(true);
    expect(screen.queryByText("回答正确")).toBeNull();
    expect(api.getAiStudy).toHaveBeenCalledTimes(1);
    expect(api.saveAiStudy).not.toHaveBeenCalled();
    expect(api.generateAiStudy).not.toHaveBeenCalled();
  });

  it("本地 AI 优先生成：调用本地 provider、保存并展示来源", async () => {
    saveLocalAiConfig();
    const rawText = JSON.stringify({ passage: PASSAGE, questions: [] });
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ saved: null }));
    vi.mocked(api.saveAiStudy).mockResolvedValue(snapshotFor({ saved: savedFor() }));
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => providerResponse(rawText),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await waitForLoaded();

    const sourceRegion = screen.getByRole("region", { name: "生成来源" });
    expect(within(sourceRegion).getByText("已就绪 · DeepSeek")).toBeTruthy();
    expect(within(sourceRegion).getByText("deepseek-chat")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /生成短文与题目/ }));
    await screen.findByRole("heading", { name: "今日英文短文" });
    await waitFor(() => expect(api.saveAiStudy).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.deepseek.com/chat/completions");
    expect(String(url)).not.toContain("sk-study");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sk-study");
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> };
    expect(body.model).toBe("deepseek-chat");
    expect(body.messages[0].content).toContain("apple — 苹果");
    expect(body.messages[0].content).toContain("travel — 旅行");
    expect(body.messages[0].content).toContain("memory — 记忆");
    expect(api.saveAiStudy).toHaveBeenCalledWith(1, rawText, "deepseek", "deepseek-chat");
    expect(api.generateAiStudy).not.toHaveBeenCalled();

    const passageRegion = screen.getByRole("region", { name: "今日英文短文" });
    expect(within(passageRegion).getByText("本地 AI · 浏览器直连")).toBeTruthy();
    expect(within(passageRegion).getByText("DeepSeek")).toBeTruthy();
    expect(within(passageRegion).getByText("deepseek-chat")).toBeTruthy();
    expect(screen.getByText(/已使用本地 AI/)).toBeTruthy();
  });

  it("生成期间禁用重复点击并显示清晰状态", async () => {
    saveLocalAiConfig();
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ saved: null }));
    const pending = deferred<Response>();
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      () => pending.promise,
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(api.saveAiStudy).mockResolvedValue(snapshotFor({ saved: savedFor() }));
    renderPage();
    await waitForLoaded();

    fireEvent.click(screen.getByRole("button", { name: /生成短文与题目/ }));
    await screen.findByText(/正在通过本地 AI/);
    const busyButton = screen.getByRole("button", { name: /正在生成/ }) as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    expect(busyButton.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(busyButton);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(providerResponse("{}"));
    });
    await screen.findByRole("heading", { name: "今日英文短文" });
    expect(api.saveAiStudy).toHaveBeenCalledTimes(1);
    const regenerate = screen.getByRole("button", { name: /重新生成/ }) as HTMLButtonElement;
    expect(regenerate.disabled).toBe(false);
  });

  it("本地保存返回 AI_STUDY_INVALID_OUTPUT 时重试一次，仍失败则改用站点默认 AI", async () => {
    saveLocalAiConfig();
    const rawText = JSON.stringify({ passage: PASSAGE, questions: [] });
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ saved: null }));
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => providerResponse(rawText),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(api.saveAiStudy).mockRejectedValue(new ApiError(422, "AI_STUDY_INVALID_OUTPUT", "AI 生成内容未通过校验"));
    vi.mocked(api.generateAiStudy).mockResolvedValue(snapshotFor({
      saved: savedFor({ source: "site", providerId: "openai", model: "gpt-4o-mini", generatedAt: "2026-12-28T05:00:00.000Z" }),
    }));
    renderPage();
    await waitForLoaded();

    fireEvent.click(screen.getByRole("button", { name: /生成短文与题目/ }));
    await screen.findByRole("heading", { name: "今日英文短文" });
    await waitFor(() => expect(api.generateAiStudy).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(api.saveAiStudy).toHaveBeenCalledTimes(2);
    expect(api.saveAiStudy).toHaveBeenNthCalledWith(1, 1, rawText, "deepseek", "deepseek-chat");
    expect(api.saveAiStudy).toHaveBeenNthCalledWith(2, 1, rawText, "deepseek", "deepseek-chat");
    expect(api.generateAiStudy).toHaveBeenCalledWith(1);

    const passageRegion = screen.getByRole("region", { name: "今日英文短文" });
    expect(within(passageRegion).getByText("站点默认 AI · 服务端代理")).toBeTruthy();
    expect(within(passageRegion).getByText("OpenAI")).toBeTruthy();
    expect(within(passageRegion).getByText("gpt-4o-mini")).toBeTruthy();
    expect(screen.getByText(/连续两次生成的输出未通过校验/)).toBeTruthy();
    expect(screen.getByText(/已自动改用站点默认 AI/)).toBeTruthy();
  });

  it("本地 AI 未配置时自动使用站点默认 AI 兜底并保存", async () => {
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ saved: null }));
    vi.mocked(api.generateAiStudy).mockResolvedValue(snapshotFor({
      saved: savedFor({ source: "site", providerId: "openai", model: "gpt-4o-mini" }),
    }));
    renderPage();
    await waitForLoaded();

    const sourceRegion = screen.getByRole("region", { name: "生成来源" });
    expect(within(sourceRegion).getByText("未配置完整")).toBeTruthy();
    expect(await within(sourceRegion).findByText("OpenAI · gpt-4o-mini")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /生成短文与题目/ }));
    await screen.findByRole("heading", { name: "今日英文短文" });
    await waitFor(() => expect(api.generateAiStudy).toHaveBeenCalledWith(1));
    expect(api.saveAiStudy).not.toHaveBeenCalled();

    const passageRegion = screen.getByRole("region", { name: "今日英文短文" });
    expect(within(passageRegion).getByText("站点默认 AI · 服务端代理")).toBeTruthy();
    expect(within(passageRegion).getByText("OpenAI")).toBeTruthy();
    expect(within(passageRegion).getByText("gpt-4o-mini")).toBeTruthy();
    expect(screen.getByText(/已自动改用站点默认 AI/)).toBeTruthy();
  });

  it("本地与站点都失败时显示可操作错误与去配置 AI 链接", async () => {
    saveLocalAiConfig();
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ saved: null }));
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => { throw new TypeError("Failed to fetch"); },
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(api.generateAiStudy).mockRejectedValue(new ApiError(409, "AI_DEFAULT_NOT_CONFIGURED", "站点默认 AI 未启用"));
    renderPage();
    await waitForLoaded();

    fireEvent.click(screen.getByRole("button", { name: /生成短文与题目/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("本地 AI");
    expect(alert.textContent).toContain("站点默认 AI");
    expect(alert.textContent).toContain("站点默认 AI 未启用或配置不完整");
    const link = within(alert).getByRole("link", { name: /去配置 AI/ });
    expect(link.getAttribute("href")).toBe("/wordbooks/ai");
    expect(api.saveAiStudy).not.toHaveBeenCalled();
    expect(api.generateAiStudy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const generateButton = screen.getByRole("button", { name: /生成短文与题目/ }) as HTMLButtonElement;
    expect(generateButton.disabled).toBe(false);
    expect(screen.queryByText(/正在通过本地 AI/)).toBeNull();
  });

  it("今日无筛词新词时提示去学习筛词", async () => {
    vi.mocked(api.getAiStudy).mockResolvedValue(snapshotFor({ words: [], saved: null }));
    renderPage();
    await screen.findByRole("heading", { name: "今天还没有筛出的新词" });
    const link = screen.getByRole("link", { name: /去学习筛词/ });
    expect(link.getAttribute("href")).toBe("/learn");
    expect(screen.queryByRole("button", { name: /生成短文与题目/ })).toBeNull();
    expect(api.getAiStudy).toHaveBeenCalledWith(1);
  });

  it("跟随词库切换重新加载今日内容", async () => {
    vi.mocked(api.getAiStudy).mockImplementation(async (bankId) => snapshotFor({
      bankId,
      bankTitle: bankId === 2 ? "六级核心" : "四级核心",
      words: bankId === 2 ? [word(21, "banana", "香蕉")] : WORDS,
      saved: null,
    }));
    renderPageWithSwitcher();
    await waitForLoaded();
    expect(api.getAiStudy).toHaveBeenCalledWith(1);
    expect(screen.getByText("四级核心")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "切换词库" }));
    await waitFor(() => expect(api.getAiStudy).toHaveBeenCalledWith(2));
    await screen.findByText("六级核心");
    const wordRegion = screen.getByRole("region", { name: "今日词清单" });
    expect(within(wordRegion).getByText("banana")).toBeTruthy();
    expect(within(wordRegion).queryByText("apple")).toBeNull();
    expect(api.getAiStudy).toHaveBeenCalledTimes(2);
  });

  it("加载失败时显示错误并可重试", async () => {
    vi.mocked(api.getAiStudy)
      .mockRejectedValueOnce(new ApiError(500, "INTERNAL_ERROR", "服务暂时不可用"))
      .mockResolvedValueOnce(snapshotFor());
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("服务暂时不可用");
    fireEvent.click(within(alert).getByRole("button", { name: /重试/ }));
    await waitForLoaded();
    expect(api.getAiStudy).toHaveBeenCalledTimes(2);
  });
});

describe("splitPassageByWords", () => {
  it("只标红完整目标词，忽略大小写与词中片段，并保留空格/换行", () => {
    const passage = "An apple, an APPLE; pineapples and apple pie.\nNew line: travel.";
    const segments = splitPassageByWords(passage, ["apple", "travel"]);
    expect(segments.map((segment) => segment.text).join("")).toBe(passage);
    expect(segments.filter((segment) => segment.highlighted).map((segment) => segment.text)).toEqual([
      "apple",
      "APPLE",
      "apple",
      "travel",
    ]);
  });

  it("优先匹配更长的目标词（如 well-known 与 well），不匹配词中片段", () => {
    const segments = splitPassageByWords("A well-known fact about well and wellness.", ["well", "well-known"]);
    expect(segments.filter((segment) => segment.highlighted).map((segment) => segment.text)).toEqual([
      "well-known",
      "well",
    ]);
  });

  it("空文本或无目标词时回退为纯文本片段", () => {
    expect(splitPassageByWords("", ["apple"])).toEqual([]);
    expect(splitPassageByWords("An apple.", [])).toEqual([{ text: "An apple.", highlighted: false }]);
  });
});
