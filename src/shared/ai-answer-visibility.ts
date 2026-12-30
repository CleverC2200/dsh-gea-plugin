export const answerVisibilityPath = "/api/gea-answer-visibility";

export type AnswerVisibility = {
  sessionId: string;
  turn: number;
  startSeq: number;
  startedAt: number;
  firstVisibleAt?: number;
  messageId?: string;
  finalVisibleAt?: number;
};
