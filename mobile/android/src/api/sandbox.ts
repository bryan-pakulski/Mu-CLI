// Sandbox health (mu/sandbox/health.py; mu/gui/routers/sandbox.py): the same snapshot as
// Settings → Sandbox on the web and `/sandbox health` in the terminal. A failed check turns its
// capability off, and the reason says why.

import { api } from './client';
import { subscribeToKind, type SSESubscription } from './sse';

export type SandboxCheckStatus = 'ok' | 'warn' | 'fail';

export interface SandboxCheck {
  id: string;
  title: string;
  status: SandboxCheckStatus;
  detail: string;
  fix: string;
}

export interface SandboxCapability {
  available: boolean;
  reason: string;
}

export interface SandboxHealth {
  checks: SandboxCheck[];
  capabilities: Record<string, SandboxCapability>;
  checked_at?: number;
}

export const CAPABILITY_LABELS: Record<string, string> = {
  file_tools: 'File tools',
  bash: 'Shell',
  network: 'Network',
  ssh: 'SSH',
  docker: 'Docker',
};

/** Vocabulary status for a check row. */
export function checkStatus(status: SandboxCheckStatus): 'done' | 'waiting' | 'failed' {
  return status === 'ok' ? 'done' : status === 'warn' ? 'waiting' : 'failed';
}

/** One sentence for the section lede: everything on, or what is off. */
export function healthSummary(snap: SandboxHealth | null): string {
  if (!snap) return 'Checking…';
  const off = Object.entries(snap.capabilities).filter(([, c]) => !c.available);
  if (!off.length) return 'Everything the sandbox needs is installed and working.';
  return `Off: ${off.map(([k]) => CAPABILITY_LABELS[k] ?? k).join(', ')}.`;
}

// Access grants (mu/sandbox/grants.py). Agents only ask; every decision is the operator's.
export type GrantStatus = 'pending' | 'active' | 'denied' | 'expired' | 'revoked';

export interface SandboxGrant {
  id: string;
  scope: string;
  kind: 'path' | 'ssh' | 'port' | 'host' | 'docker' | 'window';
  target: string;
  mode: 'ro' | 'rw';
  seconds: number;
  reason: string;
  status: GrantStatus;
  expires_at?: number | null;
  remaining_seconds: number;
}

export interface GrantDecision {
  mode?: 'ro' | 'rw';
  duration_minutes?: number;
  target?: string;
}

/** What the grant reaches, in one phrase. */
export function describeGrant(g: SandboxGrant): string {
  if (g.kind === 'ssh') return 'SSH agent, config read-only';
  if (g.kind === 'docker') return 'Docker engine';
  if (g.kind === 'window') return `Window: ${g.target}`;
  if (g.kind === 'host') return g.target;
  if (g.kind === 'port') return `Port ${g.target}`;
  return `${g.target} · ${g.mode === 'rw' ? 'read-write' : 'read-only'}`;
}

export function remainingLabel(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`;
  if (s >= 60) return `${Math.round(s / 60)} min left`;
  return `${s} s left`;
}

export const grantsApi = {
  list: () => api.get<{ grants: SandboxGrant[] }>('/api/sandbox/grants').then(r => r.grants ?? []),
  approve: (id: string, decision: GrantDecision = {}) =>
    api.post<SandboxGrant>(`/api/sandbox/grants/${encodeURIComponent(id)}/approve`, decision),
  deny: (id: string) => api.post<SandboxGrant>(`/api/sandbox/grants/${encodeURIComponent(id)}/deny`),
  revoke: (id: string) => api.post<SandboxGrant>(`/api/sandbox/grants/${encodeURIComponent(id)}/revoke`),
  /** Every request, decision and expiry, from any plane. */
  subscribe: (onGrant: (grant: SandboxGrant, event: string) => void): SSESubscription =>
    subscribeToKind('sandbox_grant', data =>
      onGrant(data.grant as unknown as SandboxGrant, String(data.event ?? ''))),
};

/** Replace or add a grant, newest first; ended grants drop out. */
export function mergeGrant(list: SandboxGrant[], grant: SandboxGrant): SandboxGrant[] {
  const rest = list.filter(g => g.id !== grant.id);
  return grant.status === 'pending' || grant.status === 'active' ? [grant, ...rest] : rest;
}

/** Standing per-workspace opt-ins (mu/sandbox/optins.py). Edited in web Settings only. */
export interface WorkspaceOptIns {
  env: string[];
  ro_paths: string[];
}

export const sandboxApi = {
  get: () => api.get<SandboxHealth>('/api/sandbox/health'),
  optins: async (): Promise<Record<string, WorkspaceOptIns>> =>
    (await api.get<{ workspaces: Record<string, WorkspaceOptIns> }>('/api/sandbox/optins')).workspaces ?? {},
  run: () => api.post<SandboxHealth>('/api/sandbox/health/run'),
  /** Live snapshots pushed after any re-run (web, terminal or this app). */
  subscribe: (onSnapshot: (snap: SandboxHealth) => void): SSESubscription =>
    subscribeToKind('sandbox_health', data => onSnapshot(data as unknown as SandboxHealth)),
};

// Per-session access (GET/PUT /api/sessions/{name}/access; mu/sandbox/session_access.py).
// Settings are the operator's only: the agent can ask for grants but never change these.
export type FolderMode = 'rw' | 'ro' | 'off';

export interface SessionAccessSettings {
  /** Per attached folder: read-write (default), read-only or off. */
  folders: Record<string, FolderMode>;
  toolchains: boolean;
  bash: boolean;
  network: boolean;
  ssh: boolean;
  docker: boolean;
  window: boolean;
  env: string[];
  ro_paths: string[];
  grant_minutes: number | null;
  /** GPUs and accelerators (PCI addresses) this session's shell may use. */
  pci_devices: string[];
  /** False lifts the CPU-time and file-size limits. */
  limits: boolean;
  unconfined: boolean;
}

/** A GPU or accelerator on the Mu machine (GET /api/sandbox/optins/choices). */
export interface SandboxDevice {
  address: string;
  name: string;
  driver: string;
  usable: boolean;
}

export interface HealthProblem {
  id: string;
  title: string;
  detail: string;
  fix: string;
  command?: string | null;
  affects: string[];
}

export interface SessionAccessView {
  session: string;
  folders: string[];
  settings: SessionAccessSettings;
  health: {
    status: string;
    headline: string;
    problems: HealthProblem[];
    capabilities: Record<string, SandboxCapability & { label?: string; cause?: string | null }>;
  };
  toolchains: string[];
  optins: Record<string, WorkspaceOptIns>;
  grants: SandboxGrant[];
}

export const accessApi = {
  get: (session: string) => api.get<SessionAccessView>(`/api/sessions/${encodeURIComponent(session)}/access`),
  save: (session: string, settings: Partial<SessionAccessSettings>) =>
    api.put<SessionAccessView>(`/api/sessions/${encodeURIComponent(session)}/access`, settings),
  devices: async (): Promise<SandboxDevice[]> =>
    (await api.get<{ devices?: SandboxDevice[] }>('/api/sandbox/optins/choices')).devices ?? [],
  /** The defaults every session starts from (Settings → Sandbox). */
  defaults: async (): Promise<SessionAccessSettings> =>
    (await api.get<{ settings: SessionAccessSettings }>('/api/sandbox/defaults')).settings,
  saveDefaults: async (settings: Partial<SessionAccessSettings>): Promise<SessionAccessSettings> =>
    (await api.put<{ settings: SessionAccessSettings }>('/api/sandbox/defaults', settings)).settings,
  /** Any plane changed this session's settings. */
  subscribe: (onChange: (session: string) => void): SSESubscription =>
    subscribeToKind('session_access', data => onChange(String(data.session ?? ''))),
};
