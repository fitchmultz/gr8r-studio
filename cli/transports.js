import http from 'node:http';
import https from 'node:https';

export class Gr8rTransports {
  #routes = new Map();

  get(apiBase, proxy, noProxy) {
    const key = JSON.stringify([apiBase, proxy, noProxy]);
    let transport = this.#routes.get(key);
    if (!transport) {
      const mod = new URL(apiBase).protocol === 'https:' ? https : http;
      // Node's Agent unrefs idle sockets and refs them again while a request is active.
      const agent = new mod.Agent({
        keepAlive: true,
        // http.Agent#keepSocketAlive needs a nonzero timeout to honor Keep-Alive: timeout=N (nodejs/node#66734); remove once nodejs/node#66779 ships.
        timeout: 15_000,
        proxyEnv: proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: noProxy } : undefined,
      });
      transport = { agent, tokens: new Map() };
      this.#routes.set(key, transport);
    }
    return transport;
  }

  destroy() {
    for (const { agent, tokens } of this.#routes.values()) {
      agent.destroy();
      tokens.clear();
    }
    this.#routes.clear();
  }

  [Symbol.dispose]() {
    this.destroy();
  }
}
