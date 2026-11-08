import { useLayoutEffect } from 'react';
import { observeTabEdgeFade } from '../../main/cobrowserTabEdgeFade';

export default function useBrowserTabEdgeFade(scrollRef, overflowing) {
  useLayoutEffect(() => {
    if (scrollRef.current) return observeTabEdgeFade(scrollRef.current);
  }, [scrollRef, overflowing]);
}
