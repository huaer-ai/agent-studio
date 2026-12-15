function selectedDockTab(sidebar, list) {
  const selected = list.querySelector('[role="tab"][aria-selected="true"]');
  const other = list.querySelector('[role="tab"][aria-selected="false"]');
  if (!selected || !other) return;
  const current = sidebar.focusedTarget(selected);
  if (current?.host !== 'dock' || !current.tabId) return;
  const sibling = sidebar.focusedTarget(other);
  if (sibling?.tabId && sibling.paneId === current.paneId && sibling.tabId !== current.tabId) return selected;
}

export function watchSidebarResize(sidebar, page = globalThis) {
  if (!sidebar?.focusedTarget || !sidebar.mounted?.getSnapshot || !page.ResizeObserver) return;
  const widths = new WeakMap();
  const observer = new page.ResizeObserver(entries => {
    for (const { target: list, contentRect: { width } } of entries) {
      const previous = widths.get(list);
      widths.set(list, width);
      if (!width || previous === width) continue;
      selectedDockTab(sidebar, list)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant', container: 'nearest' });
    }
  });
  let viewportWidth = page.innerWidth, frame;
  function observe() {
    frame = undefined;
    observer.disconnect();
    if (!sidebar.mounted.getSnapshot()) return;
    for (const list of page.document.querySelectorAll('[role="tablist"]')) {
      const selected = selectedDockTab(sidebar, list);
      if (!selected) continue;
      let strip = selected.parentElement;
      while (strip && strip !== list && !['auto', 'scroll'].includes(page.getComputedStyle(strip).overflowX)) {
        strip = strip.parentElement;
      }
      if (strip) observer.observe(strip);
    }
  }
  function resized() {
    if (viewportWidth === page.innerWidth) return;
    viewportWidth = page.innerWidth;
    frame ??= page.requestAnimationFrame(observe);
  }
  page.addEventListener('resize', resized);
  return () => {
    observer.disconnect();
    page.removeEventListener('resize', resized);
    if (frame !== undefined) page.cancelAnimationFrame(frame);
  };
}
