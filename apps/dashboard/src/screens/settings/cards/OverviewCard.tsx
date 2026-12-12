import type { SettingsResponse } from '@aidash/contracts';
import { DEFAULT_OVERVIEW_PANEL_COUNT, OVERVIEW_PANEL_COUNTS } from '@aidash/contracts';
import { Panel } from '../../../components/ui';
import { useSettingsSave } from '../useSettingsSave';
import { SavingStatus, SettingsError } from '../ui';

export interface OverviewCardProps {
  settings: SettingsResponse;
  onSaved: (settings: SettingsResponse) => void;
}

/**
 * How many live cards the Overview shows. Stored with the host settings so every
 * paired device follows the same layout; finished work moves to Recently finished.
 */
export function OverviewCard({ settings, onSaved }: OverviewCardProps) {
  const { savingKey, error, save } = useSettingsSave(settings, onSaved);
  const current = settings.overviewPanelCount ?? DEFAULT_OVERVIEW_PANEL_COUNT;

  return (
    <Panel title="Overview" subtitle="Layout of the live monitoring canvas">
      <SettingsError message={error} />
      <SavingStatus active={savingKey !== null} />
      <div className="settings-row">
        <span className="settings-row-text">
          <span className="settings-row-title">Overview cards</span>
          <span className="settings-row-help">
            Show 4, 6 or 8 live agent cards. Finished work leaves the overview and stays in Recently finished.
          </span>
        </span>
        <div className="settings-choice" role="group" aria-label="Overview cards">
          {OVERVIEW_PANEL_COUNTS.map((count) => (
            <button
              key={count}
              type="button"
              className="settings-choice-btn"
              aria-pressed={current === count}
              disabled={savingKey !== null}
              onClick={() => { void save('overviewPanelCount', { overviewPanelCount: count }); }}
            >
              {count}
            </button>
          ))}
        </div>
      </div>
    </Panel>
  );
}
