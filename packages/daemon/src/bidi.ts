/**
 * WebDriver BiDi client stub (milestone 2).
 * Connects to Firefox's localhost BiDi endpoint opened on demand by
 * RemoteControlServers.start() without setting navigator.webdriver.
 */
export class BidiClient {
  private ws: WebSocket | null = null;

  async connect(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => {
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", (err) => reject(err));
    });
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
