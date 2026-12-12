import { useEffect, useState } from 'react';
import { MonitorPlay } from 'lucide-react';
import { Panel } from '../../../components/ui';
import { navigate } from '../../../app/router';
import {
  GLANCE_PATH, MAX_IDLE_GLANCE_MINUTES, MIN_IDLE_GLANCE_MINUTES, clampIdleMinutes,
  writeIdleGlanceSettings,
} from '../../glance/glance';
import { useIdleGlanceSettings } from '../../glance/useIdleGlance';
import { FieldRow, SettingToggle } from '../ui';

/**
 * Device-local wall-tablet choice: after N idle minutes the shell opens the
 * across-the-room glance screen. It is stored on this tablet only and never sent
 * to the host, because it is a display preference, not a monitoring setting.
 */
export function GlanceCard() {
  const settings = useIdleGlanceSettings();
  const [minutesDraft, setMinutesDraft] = useState(String(settings.minutes));

  useEffect(() => {
    setMinutesDraft(String(settings.minutes));
  }, [settings.minutes]);

  function commitMinutes(): void {
    const parsed = Number(minutesDraft);
    const minutes = clampIdleMinutes(parsed);
    setMinutesDraft(String(minutes));
    if (minutes !== settings.minutes) writeIdleGlanceSettings({ ...settings, minutes });
  }

  return (
    <Panel title="Glance mode" subtitle="Read the wall tablet from across the room">
      <div className="settings-stack">
        <SettingToggle
          title="Show glance when idle"
          help="Opens the large running / waiting / failed / done screen after this tablet has been idle. Saved on this device only; it never changes host behaviour."
          checked={settings.enabled}
          onChange={(next) => writeIdleGlanceSettings({ ...settings, enabled: next })}
        />
        <FieldRow
          label="Idle minutes"
          htmlFor="settings-glance-minutes"
          help={`Between ${MIN_IDLE_GLANCE_MINUTES} and ${MAX_IDLE_GLANCE_MINUTES} minutes. Any touch, key or scroll resets the timer.`}
        >
          <input
            id="settings-glance-minutes"
            className="settings-input tabular"
            type="number"
            min={MIN_IDLE_GLANCE_MINUTES}
            max={MAX_IDLE_GLANCE_MINUTES}
            step={1}
            inputMode="numeric"
            value={minutesDraft}
            disabled={!settings.enabled}
            onChange={(event) => setMinutesDraft(event.target.value)}
            onBlur={commitMinutes}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitMinutes();
            }}
          />
        </FieldRow>
        <button
          type="button"
          className="btn"
          onClick={() => navigate(GLANCE_PATH)}
        >
          <MonitorPlay size={16} aria-hidden="true" /> Open glance now
        </button>
      </div>
    </Panel>
  );
}
