import type { SettingsProviderKind } from '@/features/settings/application/settingsHealth';
import { TextApisSettings } from '@/features/settings/TextApisSettings';
import { useSettingsStore } from '@/stores/settingsStore';

interface ModelServicesSettingsProps {
  providerKind: SettingsProviderKind;
  onProviderKindChange: (kind: SettingsProviderKind) => void;
  isDetailOpen: boolean;
  onDetailChange: (isOpen: boolean) => void;
}

export function ModelServicesSettings({
  onDetailChange,
}: ModelServicesSettingsProps) {
  const textApis = useSettingsStore((state) => state.textApis);
  const setTextApis = useSettingsStore((state) => state.setTextApis);

  return (
    <div>
      <TextApisSettings apis={textApis} onChange={setTextApis} onDetailChange={onDetailChange} />
    </div>
  );
}
