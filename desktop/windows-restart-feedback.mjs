const restart = /showTakeoverProgress\(["']restarting["']\);/g;
const confirmation =
  /(?:\(await updateDialog\.show\(parent, confirmation\)\)\.response|result\.response) !== 0 \|\| isMandatory\(\)\)\s*return false;(?=\s*}\s*await track\(["']desktop_upgrade_install_restart_click["'], \{\}\);)/g;

export function withWindowsRestartFeedback(source) {
  const approved = [...source.matchAll(confirmation)];
  if (approved.length !== 1) throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
  const branch = source.slice(Math.max(0, approved[0].index - 900), approved[0].index);
  if (![...branch.matchAll(restart)].length || !branch.includes("currentDialogWindow()"))
    throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
  if (
    approved[0][0].startsWith("result.") &&
    !branch.includes("const result = await updateDialog.show(parent, confirmation);")
  )
    throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
  return source.replace(
    confirmation,
    (guard) => guard + '\n\t\t\tshowTakeoverProgress("restarting");',
  );
}
