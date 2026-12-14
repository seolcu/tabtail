import { NATIVE_HOST_NAME, VERSION } from "@tabtail/shared";

let port: browser.runtime.Port | null = null;

function connect(): void {
  try {
    port = browser.runtime.connectNative(NATIVE_HOST_NAME);
    port.onDisconnect.addListener(() => {
      port = null;
    });
    port.postMessage({
      id: "hello",
      type: "hello",
      payload: { version: VERSION },
    });
  } catch (err) {
    console.warn("[tabtail] native host unavailable:", err);
  }
}

connect();
