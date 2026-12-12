import { Panel } from '../../../components/ui';
import { useAttentionPreferences, writeAttentionPreference } from '../../../lib/attention';
import { SettingToggle } from '../ui';

/**
 * Device-local attention alerts. These choices live in this browser's storage and are
 * never sent to the host; the dashboard still only observes, it never answers an agent.
 */
export function DeviceAlertsCard() {
  const preferences = useAttentionPreferences();
  return (
    <Panel title="Alert on this device" subtitle="Local sound, vibration and visual flash">
      <div className="settings-stack">
        <SettingToggle
          title="Sound"
          help="A short tone when an agent fails or awaits input. At most one alert per agent every two minutes."
          checked={preferences.sound}
          onChange={(next) => writeAttentionPreference('sound', next)}
        />
        <SettingToggle
          title="Vibration"
          help="Vibrate this tablet when an agent fails or awaits input, where the browser supports it."
          checked={preferences.vibration}
          onChange={(next) => writeAttentionPreference('vibration', next)}
        />
        <SettingToggle
          title="Alert while the page is hidden"
          help="Off: sound, vibration and flash are muted while the dashboard tab is not visible."
          checked={preferences.whenHidden}
          onChange={(next) => writeAttentionPreference('whenHidden', next)}
        />
        <p className="settings-info xs muted">
          Saved on this device only. The visual flash is always shown while this page is visible.
        </p>
      </div>
    </Panel>
  );
}
