import assert from "node:assert/strict";

export function watchConfirmation(expectProgress) {
  const button = document.querySelector("#actions button");
  if (!button || button.disabled || !/restart|重启|重新启动/iu.test(button.textContent))
    throw new Error("FEEDBACK_NOT_READY");
  return new Promise((resolve) => {
    button.addEventListener(
      "click",
      (event) => {
        if (!event.isTrusted) return;
        const start = event.timeStamp;
        const clickUtcMs = Math.round(performance.timeOrigin + start);
        if (!expectProgress) {
          resolve({ clickUtcMs, visibleFrameUtcMs: null, clickToVisibleMs: null });
          return;
        }
        const visible = () => {
          const title = document.getElementById("title");
          if (
            document.visibilityState !== "visible" ||
            !document.body.classList.contains("visible") ||
            !title ||
            !/^(Restarting|正在重启)(…|\.\.\.)$/u.test(title.textContent.trim()) ||
            document.querySelector("#actions button") ||
            !document.getElementById("close")?.hidden ||
            !title.checkVisibility({ opacityProperty: true, visibilityProperty: true })
          )
            return false;
          const rect = title.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            title.contains(
              document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
            )
          );
        };
        let observed = false;
        function frame() {
          const current = visible();
          if (observed && current) {
            const now = performance.now();
            resolve({
              clickUtcMs,
              visibleFrameUtcMs: Math.round(performance.timeOrigin + now),
              clickToVisibleMs: Math.ceil(now - start),
            });
          } else {
            observed = current;
            requestAnimationFrame(frame);
          }
        }
        requestAnimationFrame(frame);
      },
      { once: true, capture: true },
    );
  });
}

export function firstFrameEvidence(value, expected) {
  const { clickUtcMs, visibleFrameUtcMs, clickToVisibleMs } = value;
  assert.ok(Number.isSafeInteger(clickUtcMs) && clickUtcMs > 0, "FEEDBACK_CLICK_REQUIRED");
  if (expected) {
    assert.ok(
      Number.isSafeInteger(visibleFrameUtcMs) &&
        Number.isSafeInteger(clickToVisibleMs) &&
        clickToVisibleMs >= 0 &&
        visibleFrameUtcMs >= clickUtcMs &&
        Math.abs(visibleFrameUtcMs - clickUtcMs - clickToVisibleMs) <= 1,
      "FEEDBACK_VISIBLE_FRAME_REQUIRED",
    );
  } else {
    assert.equal(visibleFrameUtcMs, null);
    assert.equal(clickToVisibleMs, null);
  }
  return {
    clickUtcMs,
    visibleFrameUtcMs,
    clickToVisibleMs,
    source: expected ? "candidate" : "prior-release",
  };
}

export async function clickRestart(page, expected) {
  assert.equal(page.url, "dsh-app://shell/update-dialog.html");
  const url = new URL(page.webSocketDebuggerUrl);
  assert.ok(url.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const ws = new WebSocket(url);
  let sequence = 0;
  const pending = new Map();
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Error("FEEDBACK_TIMEOUT"));
      }, 12000);
      pending.set(id, { resolve, reject, timeout });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const closed = () => {
    for (const call of pending.values()) {
      clearTimeout(call.timeout);
      call.reject(Error("FEEDBACK_TARGET_CLOSED"));
    }
    pending.clear();
  };
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    clearTimeout(call.timeout);
    if (message.error || message.result.exceptionDetails)
      call.reject(Error("FEEDBACK_COMMAND_FAILED"));
    else call.resolve(message.result.result?.value);
  });
  ws.addEventListener("close", closed);
  ws.addEventListener("error", closed);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("FEEDBACK_CONNECT_TIMEOUT")), 10000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(Error("FEEDBACK_CONNECT_FAILED"));
        },
        { once: true },
      );
    });
    const point = await send("Runtime.evaluate", {
      expression: "(" + confirmationPoint.toString() + ")()",
      returnByValue: true,
    });
    const outcome = send("Runtime.evaluate", {
      expression: "(" + watchConfirmation.toString() + ")(" + JSON.stringify(expected) + ")",
      awaitPromise: true,
      returnByValue: true,
    });
    const press = async () => {
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          ...point,
          type,
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
        });
    };
    const [receipt] = await Promise.all([outcome, press()]);
    return firstFrameEvidence(receipt, expected);
  } finally {
    closed();
    ws.close();
  }
}

function confirmationPoint() {
  if (
    location.href !== "dsh-app://shell/update-dialog.html" ||
    document.visibilityState !== "visible"
  )
    throw new Error("FEEDBACK_DIALOG_NOT_VISIBLE");
  const button = document.querySelector("#actions button");
  if (!button || button.disabled || !/restart|重启|重新启动/iu.test(button.textContent))
    throw new Error("FEEDBACK_BUTTON_MISSING");
  const { left, top, width, height } = button.getBoundingClientRect();
  const x = left + width / 2,
    y = top + height / 2;
  if (!(width > 0 && height > 0 && button.contains(document.elementFromPoint(x, y))))
    throw new Error("FEEDBACK_BUTTON_COVERED");
  return { x, y };
}
