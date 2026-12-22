import { createHash } from "node:crypto";

const principals = new Set([
  "adf61ef5a67e3d8bd1c4b29de671ed820787f0d0c29576715905aa8524f50ed0",
  "f559f3e5546a99c9527c4e07b9420d6f3806de89b23c5b46446da901366729fb",
  "326e1140dcc197592c901241997d222377e4cb9c6f231c18ac207240069ffe55",
  "9523fe80f1ba47c90a5ae7c7ca4d8123bb1f4c10a1df5939b1603c91f69f8622",
  "4c570d362b9d8d7680d7dbecfeaa8e5c6e3eaeb49f443633f48ce6298f32ee25",
]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function isSapOperator(principal: string) {
  return principals.has(digest(principal));
}
