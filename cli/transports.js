import http from 'node:http';
import https from 'node:https';

/**
 * @typedef {{
 *   controller: AbortController;
 *   waiters: number;
 *   promise: Promise<string>;
 * }} PendingTokenBootstrap
 */

/**
 * @typedef {{
 *   explicitToken: string;
 *   token: string;
 *   generation: number;
 *   pending?: PendingTokenBootstrap | undefined;
 * }} TransportAuthState
 */

/**
 * @typedef {{
 *   agent: http.Agent | https.Agent;
 *   tokens: Map<string, TransportAuthState>;
 * }} TransportRoute
 * @typedef {{
 *   proxy: string;
 *   noProxy: string;
 *   proxyEnv?: http.AgentOptions['proxyEnv'];
 * }} ProxyRoute
 */

export class Gr8rTransports {
  /** @readonly @type {Map<string, TransportRoute>} */
  #routes = new Map();

  /**
   * @param {string} apiBase
   * @param {ProxyRoute} route
   * @returns {TransportRoute}
   */
  get(apiBase, { proxy, noProxy, proxyEnv }) {
    const key = JSON.stringify([apiBase, proxy, noProxy]);
    let transport = this.#routes.get(key);
    if (!transport) {
      const mod = new URL(apiBase).protocol === 'https:' ? https : http;
      // Node's Agent unrefs idle sockets and refs them again while a request is active.
      const agent = new mod.Agent({
        keepAlive: true,
        // http.Agent#keepSocketAlive needs a nonzero timeout to honor Keep-Alive: timeout=N (nodejs/node#66734); remove once nodejs/node#66779 ships.
        timeout: 15_000,
        proxyEnv,
      });
      transport = { agent, tokens: new Map() };
      this.#routes.set(key, transport);
    }
    return transport;
  }

  /** @returns {void} */
  destroy() {
    for (const { agent, tokens } of this.#routes.values()) {
      agent.destroy();
      tokens.clear();
    }
    this.#routes.clear();
  }

  /** @returns {void} */
  [Symbol.dispose]() {
    this.destroy();
  }
}
