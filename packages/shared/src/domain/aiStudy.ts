/** Shared prompt builder for AI 助学 daily passage + quiz generation. */
export const AI_STUDY_QUESTION_COUNT = 5;
export const AI_STUDY_OPTION_COUNT = 4;

export interface AiStudyTargetWord {
  headword: string;
  meaningZh: string;
}

export function buildAiStudyPrompt(words: readonly AiStudyTargetWord[]): string {
  const list = words.map((word, index) => `${index + 1}. ${word.headword}${word.meaningZh ? ` — ${word.meaningZh}` : ''}`).join('\n');
  return [
    'You are an experienced English teacher creating reading material for Chinese learners.',
    `Target words (${words.length} total, from today's new-word screening):`,
    list,
    'Task:',
    '1. Write ONE coherent English passage (about 150–260 words; lengthen it if needed) that uses EVERY target word at least once. Keep each target word in its exact given spelling; do not replace it with a synonym or change its tense/plural.',
    '2. Then write exactly 5 single-choice questions about the passage or the target words. Questions and options must be in English; each question must have exactly 4 options with one correct answer; include a concise Chinese explanation for the correct answer.',
    '3. Return ONLY a JSON object, with no markdown fences and no extra commentary, in exactly this shape:',
    '{"passage":"...","questions":[{"question":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}',
    'Rules: questions.length is exactly 5; options.length is exactly 4; answerIndex is an integer from 0 to 3; the passage contains every target word exactly as given; do not output HTML.',
  ].join('\n');
}
