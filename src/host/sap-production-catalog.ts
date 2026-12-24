import { createHash } from "node:crypto";

const principals = new Set([
  "adf61ef5a67e3d8bd1c4b29de671ed820787f0d0c29576715905aa8524f50ed0",
  "f559f3e5546a99c9527c4e07b9420d6f3806de89b23c5b46446da901366729fb",
  "326e1140dcc197592c901241997d222377e4cb9c6f231c18ac207240069ffe55",
  "9523fe80f1ba47c90a5ae7c7ca4d8123bb1f4c10a1df5939b1603c91f69f8622",
  "4c570d362b9d8d7680d7dbecfeaa8e5c6e3eaeb49f443633f48ce6298f32ee25",
  "b481ce2e188bda1a1d1bf5af2eb7b1374f6aa1f9fd8a0db36a4938876d3c99a6",
  "8e93faee56a306f14c5a0ba19afa802770140ceaf4d5b2ff0c3bf7ce9df5abae",
  "ecd0801a626938cfb942d54f1ca2b527edf4ba11582dbfe73d92b7ec79eb21ab",
  "7c0e2f6f3867fa15ef3445f44a024befa3916e93a6e343de4e2b4b781b995119",
  "21f5b9d003165eaab2755bd7444c182ab804b1867f6939cc8e8891457f93ee31",
  "a0aaa390e431e18519d1d67232a0698e3e162763553c30062dcdfe1f29593168",
  "233d16e0900b72eb78754b1ed73a5d6d8407204266f262a660fc6842de0ef7d1",
]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function isSapOperator(principal: string) {
  return principals.has(digest(principal));
}
