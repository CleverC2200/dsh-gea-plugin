const restart = /showTakeoverProgress\(["']restarting["']\);/g;
const confirmation =
  /(?:\(await updateDialog\.show\(parent, confirmation\)\)\.response|result\.response) !== 0 \|\| isMandatory\(\)\)\s*return false;(?=\s*(})?\s*await track\(["']desktop_upgrade_install_restart_click["'], \{\}\);)/g;

export function withWindowsRestartFeedback(source) {
  const approved = [...source.matchAll(confirmation)];
  if (approved.length !== 1) throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
  const branch = source.slice(Math.max(0, approved[0].index - 900), approved[0].index);
  if (!branch.includes("currentDialogWindow()")) throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
  if (!approved[0][1]) {
    const native =
      'if (!await mandatoryUI?.confirm(updates.state.version ?? "", warning)) return false;';
    const progress = "mandatoryUI?.preparingRestart(stillActive !== null);";
    if (
      !approved[0][0].startsWith("(await updateDialog.show(") ||
      !branch.includes(native) ||
      !source.slice(approved[0].index).includes(progress)
    )
      throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
    return source;
  }
  if (![...branch.matchAll(restart)].length) throw new Error("WINDOWS_RESTART_FEEDBACK_DRIFT");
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
