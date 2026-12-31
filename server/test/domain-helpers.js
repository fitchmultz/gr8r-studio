import assert from 'node:assert/strict';
import { DomainError, createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createProject } from '../../src/core/domain/projects.js';

/**
 * @import { ProjectInput, WorkspaceData, WorkspaceProject, WorkspaceState } from '../../types/fork-domain.js';
 */

export const FIXED_NOW = Date.UTC(2026, 10, 14, 18, 0, 0);

/**
 * @param {ProjectInput} [project]
 * @param {number} [now]
 * @returns {{ state: WorkspaceState; data: WorkspaceData; project: WorkspaceProject }}
 */
export function createProjectWorkspace(project = { name: 'Workspace', key: 'WRK' }, now = FIXED_NOW) {
  const state = createDefaultState(now);
  const created = createProject(state.data, project, { now });
  return { state, data: state.data, project: created };
}

/**
 * @param {WorkspaceState} base
 * @param {WorkspaceState} server
 * @param {WorkspaceState} client
 * @param {{ now?: number | undefined }} [opts]
 * @returns {{ state: WorkspaceState; rekeyed: boolean; reconciled: boolean }}
 */
export function mergePeer(base, server, client, opts) {
  return applyWorkspacePatch(server, diffWorkspacePatch(base, client), opts);
}

/**
 * @param {() => unknown} fn
 * @param {number} [status]
 * @param {RegExp} [message]
 * @returns {void}
 */
export function assertDomainError(fn, status = 400, message) {
  assert.throws(fn, err => err instanceof DomainError && err.status === status && (message === undefined || message.test(err.message)));
}
