import { useState } from 'react';
import { addressValue } from '../../main/cobrowserNavigationProjection';

// Memory-only and shared by the ordinary and PRIVATE UI, never by their data
// channels. Key includes conversation/device/tab so drafts cannot cross owners.
export default function useBrowserAddress(key, tab) {
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(null);
  const value = addressValue(key, tab?.navigation, tab?.url, draft, pending);
  return {
    value,
    edit: text => setDraft({ key, value: text }),
    blur: () => setDraft(null),
    submit: () => {
      setPending({ key, value, instance: tab?.navigation?.instance, sequence: tab?.navigation?.sequence });
      setDraft(null);
      return value;
    },
  };
}
