import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { withWindowsRestartFeedback } from "./windows-restart-feedback.mjs";

const input = `async () => {
  if (desktopUpdating()) showTakeoverProgress("restarting");
  else if (isMandatory()) {
    if (!await mandatoryUI.confirm()) return false;
  } else {
    const parent = currentDialogWindow();
    if (parent === void 0) return false;
    if ((await updateDialog.show(parent, confirmation)).response !== 0 || isMandatory()) return false;
  }
  await track("desktop_upgrade_install_restart_click", {});
  await host.updateTasks("lock");
  return true;
}`;

async function exercise({
  cancelled = false,
  mandatory = false,
  changed = false,
  takeover = false,
  fail = false,
} = {}) {
  const events = [];
  let locked;
  const blocked = new Promise((resolve) => {
    locked = resolve;
  });
  const prepare = runInNewContext(withWindowsRestartFeedback(input), {
    confirmation: {},
    currentDialogWindow: () => ({}),
    isMandatory: () => mandatory || (changed && events.length > 0),
    desktopUpdating: () => takeover,
    mandatoryUI: {
      confirm: async () => {
        events.push("mandatory");
        return true;
      },
    },
    updateDialog: {
      show: async () => {
        events.push("confirm");
        return { response: Number(cancelled) };
      },
    },
    showTakeoverProgress: (phase) => events.push(phase),
    track: async () => {
      events.push("track");
      await blocked;
    },
    host: {
      updateTasks: async (task) => {
        events.push(task);
        if (fail) throw new Error("busy");
      },
    },
  });
  const pending = prepare();
  await new Promise(setImmediate);
  const early = [...events];
  locked();
  if (fail) await assert.rejects(pending, /busy/);
  else assert.equal(await pending, !(changed || cancelled));
  return { early, events };
}

test("approved click shows the blocking update view before analytics or host shutdown", async () => {
  for (const fail of [true, false]) {
    const { early, events } = await exercise({ fail });
    assert.deepEqual(early, ["confirm", "restarting", "track"]);
    assert.deepEqual(events, [...early, "lock"]);
  }
});

test("cancel, changed policy, mandatory and takeover retain their own paths", async () => {
  assert.deepEqual((await exercise({ cancelled: true })).events, ["confirm"]);
  assert.deepEqual((await exercise({ changed: true })).events, ["confirm"]);
  assert.deepEqual((await exercise({ mandatory: true })).events, ["mandatory", "track", "lock"]);
  assert.deepEqual((await exercise({ takeover: true })).events, ["restarting", "track", "lock"]);
});

test("an unknown or duplicated confirmation path fails the Windows build", () => {
  for (const other of [
    input + input,
    input.replace("isMandatory()) return false", "false) return false"),
    input.replace("showTakeoverProgress", "other"),
  ])
    assert.throws(() => withWindowsRestartFeedback(other), /FEEDBACK_DRIFT/);
});

test("native confirmation and restart progress remain owned by the desktop", () => {
  const native = `async () => {
    const parent = currentDialogWindow();
    if (isMandatory()) {
      if (!await mandatoryUI?.confirm(updates.state.version ?? "", warning)) return false;
    } else if ((await updateDialog.show(parent, confirmation)).response !== 0 || isMandatory()) return false;
    await track("desktop_upgrade_install_restart_click", {});
    const stillActive = await host.updateTasks("lock");
    mandatoryUI?.preparingRestart(stillActive !== null);
    return true;
  }`;
  assert.equal(withWindowsRestartFeedback(native), native);
  for (const changed of [
    native + native,
    input + native,
    native.replace("preparingRestart", "other"),
    native.replace("(await updateDialog.show(parent, confirmation)).response", "result.response"),
    native.replace("|| isMandatory()", ""),
    native.replace("mandatoryUI?.confirm", "other"),
  ])
    assert.throws(() => withWindowsRestartFeedback(changed), /FEEDBACK_DRIFT/);
});
