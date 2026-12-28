import { defineDoc, defineExtension, defineTool, ProviderDoc, section } from '@earendil-works/pi-durable';
import { createGr8rDurableExtensionWithPrimitives } from './core.js';

export { createGr8rDurableExtensionWithPrimitives, GR8R_DURABLE_EXTENSION_NAME, GR8R_SESSION_DOC_NAME, GR8R_SECTION_KEY } from './core.js';
export { FetchGr8rClient } from './http-client.js';

/** @import { Extension, ToolExecutionApi, ToolRegistration, RewindableConversationDocToken } from '@earendil-works/pi-durable' */
/** @import { DurableOptions, Gr8rSession } from './core.js' */

/**
 * @typedef {ToolExecutionApi} ExecutionApi
 * @typedef {Parameters<ToolRegistration['execute']>[2]} CallContext
 * @typedef {Extension} DurableExtension
 * @typedef {RewindableConversationDocToken<Gr8rSession>} SessionDoc
 * @typedef {{
 *   defineDoc: typeof defineDoc;
 *   defineExtension: typeof defineExtension;
 *   defineTool: typeof defineTool;
 *   section: typeof section;
 *   ProviderDoc?: typeof ProviderDoc;
 * }} DurablePrimitives
 */

/**
 * @param {DurableOptions} [options]
 * @returns {DurableExtension}
 */
export function createGr8rDurableExtension(options) {
  return createGr8rDurableExtensionWithPrimitives({ defineDoc, defineExtension, defineTool, ProviderDoc, section }, options);
}
