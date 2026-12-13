import { Pin, Plus } from 'lucide-react';
import type { ChangeEvent, ReactNode, SyntheticEvent } from 'react';
import type { DashboardPanel, PanelSlot, PanelTarget } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { pinPanelTarget } from '../../store/selectors';
import { updateSettings } from '../settings/api';

export type { PanelSlot };

/** Where a panel sits and whether its target is a saved pin. */
export interface PanelPlacement {
  slot: PanelSlot;
  pinned: boolean;
}

/**
 * Saves a pin change: the store updates first so the Overview reacts at once, then
 * the host settings are patched; on failure the previous panels come back.
 */
export async function savePanelPin(slot: PanelSlot, target: PanelTarget | null): Promise<void> {
  const state = useDashboard.getState();
  const previous: readonly DashboardPanel[] | null = state.configuredPanels;
  const next = pinPanelTarget(previous ?? state.snapshot?.panels ?? null, slot, target);
  state.applySettingsPanels(next);
  try {
    await updateSettings({ panels: next });
  } catch {
    // Only undo the write this call made: a later save may already have replaced
    // `next` in the store, and restoring our stale snapshot would discard it.
    const current = useDashboard.getState();
    if (current.configuredPanels === next) current.applySettingsPanels(previous);
  }
}

function stop(event: SyntheticEvent): void {
  event.stopPropagation();
}

const KEEP = '__keep';
const UNPIN = '__unpin';

/** A native select (good on touch screens) listing every group and agent. */
function TargetSelect({ slot, current, pinned, name, label }: {
  slot: PanelSlot;
  current: PanelTarget | null;
  pinned?: boolean;
  name?: string;
  label: string;
}) {
  const groups = useDashboard((state) => state.snapshot?.groups ?? []);
  const agents = useDashboard((state) => state.snapshot?.agents ?? []);
  const privacyMode = useDashboard((state) => state.privacyMode);

  function choose(event: ChangeEvent<HTMLSelectElement>): void {
    const value = event.target.value;
    if (value === KEEP) {
      if (current) void savePanelPin(slot, current);
      return;
    }
    if (value === UNPIN) {
      void savePanelPin(slot, null);
      return;
    }
    const [kind, ...rest] = value.split(':');
    const id = rest.join(':');
    if ((kind === 'agent' || kind === 'group') && id) void savePanelPin(slot, { kind, id });
  }

  return (
    <select
      className="panel-picker-select"
      aria-label={label}
      title={label}
      value=""
      onChange={choose}
      onClick={stop}
      onKeyDown={stop}
    >
      <option value="" disabled>{label}</option>
      {current ? (
        pinned
          ? <option value={UNPIN}>Unpin (fill this slot automatically)</option>
          : <option value={KEEP}>{`Keep ${name ?? 'this panel'} here`}</option>
      ) : null}
      {groups.length > 0 ? (
        <optgroup label="Show a group here">
          {groups.map((group) => (
            <option key={group.id} value={`group:${group.id}`}>{group.name}</option>
          ))}
        </optgroup>
      ) : null}
      <optgroup label="Show an agent here">
        {agents.map((agent, index) => (
          <option key={agent.id} value={`agent:${agent.id}`}>
            {maskAgentName(agent.name, index, privacyMode)}
          </option>
        ))}
      </optgroup>
    </select>
  );
}

/**
 * One icon-sized control per panel: pin what it shows, unpin it, or pin a
 * different agent or group into the slot. Highlighted while pinned.
 */
export function PanelPinMenu({ slot, pinned, target, name }: PanelPlacement & { target: PanelTarget; name: string }) {
  const label = pinned ? `${name} is pinned here. Change or unpin` : `Pin ${name} or choose another panel`;
  return (
    <span className="icon-btn panel-picker" data-size="sm" data-pinned={pinned ? 'true' : undefined}>
      <Pin size={15} aria-hidden="true" fill={pinned ? 'currentColor' : 'none'} />
      <TargetSelect slot={slot} current={target} pinned={pinned} name={name} label={label} />
    </span>
  );
}

/** The free-slot placeholder: picking from it pins that target into the slot. */
export function AddPanelTile({ slot }: { slot: PanelSlot | null }): ReactNode {
  return (
    <div className="add-panel">
      <span className="add-panel-icon" aria-hidden="true"><Plus size={18} /></span>
      <span className="bold">Add a panel</span>
      <span className="xs">Pin any agent or group here. Unpinned slots fill automatically.</span>
      {slot ? <TargetSelect slot={slot} current={null} label="Pin an agent or group to this slot" /> : null}
    </div>
  );
}
