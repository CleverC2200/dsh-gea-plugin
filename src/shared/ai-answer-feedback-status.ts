export const answerFeedbackStatusPath = "/api/gea-answer-feedback-status";

export type AnswerFeedbackAddress = { sessionId: string; messageId: string };
export type AnswerFeedbackStatus = "pending" | "failed" | "blocked";
export type AnswerFeedbackSnapshot = {
  revision: number;
  entries: (AnswerFeedbackAddress & { status: AnswerFeedbackStatus })[];
};

export const answerFeedbackKey = ({ sessionId, messageId }: AnswerFeedbackAddress) =>
  JSON.stringify([sessionId, messageId]);
