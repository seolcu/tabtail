interface PopupState {
  connected: boolean;
  deviceId: string;
  version: string;
  webChatEnabled: boolean;
  pendingSwitchPrompt: boolean;
  pendingPermissions: Array<{
    id: string;
    clientKind: string;
    tool: string;
    domain: string;
    summary: string;
  }>;
}

async function render(): Promise<void> {
  const state = (await browser.runtime.sendMessage({ popupAction: "getState" })) as PopupState;
  const statusEl = document.getElementById("status")!;
  statusEl.textContent = state.connected ? "connected" : "disconnected";
  statusEl.className = state.connected ? "badge ok" : "badge";

  document.getElementById("device")!.textContent = `Device: ${state.deviceId} · v${state.version}`;

  const webChatToggle = document.getElementById("webchat") as HTMLInputElement;
  webChatToggle.checked = state.webChatEnabled;

  const switchBox = document.getElementById("switch-box")!;
  switchBox.innerHTML = "";
  if (state.pendingSwitchPrompt) {
    const card = document.createElement("div");
    card.className = "card";
    card.textContent = "An agent requested to switch to this browser.";
    const btn = document.createElement("button");
    btn.className = "primary";
    btn.textContent = "Use this browser";
    btn.onclick = async () => {
      await browser.runtime.sendMessage({ popupAction: "acceptSwitchBrowser" });
      await render();
    };
    const row = document.createElement("div");
    row.className = "actions";
    row.appendChild(btn);
    card.appendChild(row);
    switchBox.appendChild(card);
  }

  const promptsEl = document.getElementById("prompts")!;
  promptsEl.innerHTML = "";
  for (const p of state.pendingPermissions) {
    const card = document.createElement("div");
    card.className = "card";
    const title = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = p.domain;
    title.append(strong, ` (${p.clientKind})`);
    const body = document.createElement("div");
    body.className = "muted";
    body.textContent = p.summary;
    const actions = document.createElement("div");
    actions.className = "actions";

    const addBtn = (label: string, decision: string, cls = "") => {
      const b = document.createElement("button");
      b.textContent = label;
      if (cls) b.className = cls;
      b.onclick = async () => {
        await browser.runtime.sendMessage({
          popupAction: "resolvePermission",
          id: p.id,
          decision,
        });
        await render();
      };
      actions.appendChild(b);
    };
    addBtn("Allow once", "allow_once", "primary");
    addBtn("Always", "allow_always");
    addBtn("Deny", "deny", "danger");

    card.append(title, body, actions);
    promptsEl.appendChild(card);
  }
}

document.getElementById("webchat")!.addEventListener("change", async (ev) => {
  const checked = (ev.target as HTMLInputElement).checked;
  await browser.runtime.sendMessage({ popupAction: "setWebChat", enabled: checked });
  await render();
});

void render();
