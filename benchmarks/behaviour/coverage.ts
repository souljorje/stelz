import type { Cadence, WindowState } from './coverage-page.ts';
import { navigate, type Session } from './driver.ts';
import {
  coverLabel,
  openCoverLabel,
  startCoverageFixture,
  waitFor,
} from './fixture.ts';
import { type Condition, conditions, sampleMs, timerMs } from './tasks.ts';

function intersection(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, width) * Math.max(0, height);
}

function outer(state: WindowState) {
  return {
    x: state.x,
    y: state.y,
    width: state.outerWidth,
    height: state.outerHeight,
  };
}

function viewport(state: WindowState) {
  const {
    viewportX: x,
    viewportY: y,
    innerWidth: width,
    innerHeight: height,
  } = state;
  if (x === null || y === null || width <= 0 || height <= 0) {
    return null;
  }
  const rect = { x, y, width, height };
  return intersection(rect, outer(state)) === width * height ? rect : null;
}

function overlap(probe: WindowState, cover: WindowState) {
  // The two pages must report a common CSS coordinate scale.
  if (
    probe.screenWidth !== cover.screenWidth ||
    probe.screenHeight !== cover.screenHeight ||
    probe.pixelRatio !== cover.pixelRatio ||
    probe.pixelRatio <= 0 ||
    probe.outerWidth <= 0 ||
    cover.outerWidth <= 0 ||
    probe.outerHeight <= 0 ||
    cover.outerHeight <= 0 ||
    probe.screenWidth <= 0 ||
    probe.screenHeight <= 0
  ) {
    return null;
  }
  const area = intersection(outer(probe), outer(cover));
  const outerArea = probe.outerWidth * probe.outerHeight;
  const probeViewport = viewport(probe);
  const coverViewport = viewport(cover);
  return {
    areaCssPx2: area,
    probeFraction: area / outerArea,
    // Use the opaque content rectangle. Browser chrome and shadows do not count.
    minViewportFraction:
      probeViewport && coverViewport
        ? intersection(probeViewport, coverViewport) /
          (probeViewport.width * probeViewport.height)
        : null,
  };
}

function rates(sample: Cadence | undefined) {
  return sample
    ? {
        ...sample,
        rafPerSecond: (sample.rafCount * 1000) / sample.elapsedMs,
        timerPerSecond: (sample.timerCount * 1000) / sample.elapsedMs,
      }
    : null;
}

function stableFocus(sample: Cadence, focus: boolean) {
  return (
    sample.start.focused === focus &&
    sample.end.focused === focus &&
    sample.focusChanges === 0
  );
}

function stableBounds({ start, end }: Cadence) {
  return (
    [
      'x',
      'y',
      'outerWidth',
      'outerHeight',
      'innerWidth',
      'innerHeight',
      'viewportX',
      'viewportY',
      'screenWidth',
      'screenHeight',
      'pixelRatio',
    ] as const
  ).every((key) => start[key] === end[key]);
}

function distinctPopup(probe: WindowState, cover: WindowState) {
  return (
    cover.probeOpener &&
    !probe.probeOpener &&
    (['x', 'y', 'outerWidth', 'outerHeight'] as const).some(
      (key) => probe[key] !== cover[key],
    )
  );
}

export function coverageEvidence(
  condition: Condition,
  primary: Cadence | undefined,
  secondary: Cadence | undefined,
) {
  const covered = condition === 'covered';
  const start =
    primary && secondary ? overlap(primary.start, secondary.start) : null;
  const end = primary && secondary ? overlap(primary.end, secondary.end) : null;
  const reasons: string[] = [];
  const skewMs =
    primary && secondary
      ? Math.abs(primary.startedAtUnixMs - secondary.startedAtUnixMs)
      : null;
  if (!primary) {
    reasons.push('missing_probe_sample');
  }
  if (covered && !secondary) {
    reasons.push('missing_cover_sample');
  }
  if (primary && !stableFocus(primary, !covered)) {
    reasons.push('probe_focus_unverified');
  }
  if (secondary && !stableFocus(secondary, covered)) {
    reasons.push('cover_focus_unverified');
  }
  if (
    primary &&
    (!stableBounds(primary) ||
      (!covered && !primary.start.visible) ||
      primary.start.visible !== primary.end.visible ||
      primary.visibilityChanges !== 0)
  ) {
    reasons.push('probe_bounds_or_visibility_changed');
  }
  if (
    secondary &&
    (!stableBounds(secondary) ||
      !secondary.start.visible ||
      !secondary.end.visible ||
      secondary.visibilityChanges !== 0)
  ) {
    reasons.push('cover_bounds_or_visibility_changed');
  }
  if (covered) {
    if (
      primary &&
      secondary &&
      (!distinctPopup(primary.start, secondary.start) ||
        !distinctPopup(primary.end, secondary.end))
    ) {
      reasons.push('distinct_native_popup_unverified');
    }
    if (!start || !end) {
      reasons.push('window_bounds_incomparable');
    } else if (
      start.minViewportFraction === null ||
      end.minViewportFraction === null
    ) {
      reasons.push('viewport_bounds_unverified');
    } else if (
      start.minViewportFraction !== 1 ||
      end.minViewportFraction !== 1
    ) {
      reasons.push('full_viewport_coverage_unverified');
    }
  }
  if (skewMs !== null && skewMs > 250) {
    reasons.push('measurement_starts_not_aligned');
  }
  if (
    [primary, secondary].some(
      (sample) => sample && Math.abs(sample.elapsedMs - sampleMs) > 150,
    )
  ) {
    reasons.push('elapsed_outside_sample_tolerance');
  }
  return {
    condition,
    status: reasons.length ? 'inconclusive' : 'verified',
    reasons,
    overlap: { start, end },
    skewMs,
    probe: rates(primary),
    cover: rates(secondary),
  };
}

export type Coverage = Awaited<ReturnType<typeof runCoverage>>;

export async function runCoverage(
  session: Session,
  js: string,
  signal: AbortSignal,
) {
  const fixture = startCoverageFixture(js);
  const { probe, cover } = fixture.pages;
  const issues: string[] = [];
  let popupId: string | undefined;
  let popupObserved = false;
  const foreground = (tabId?: string) =>
    session.action('tab_scroll', { direction: 'down', amount: 0 }, tabId);
  async function attempt(stage: string, work: () => Promise<void>) {
    if (signal.aborted) {
      return;
    }
    try {
      await work();
    } catch (error) {
      const detail =
        error instanceof Error &&
        /^(coverage_[a-z_]+|mcp_[a-z_]+_failed)$/.test(error.message)
          ? error.message
          : 'failed';
      issues.push(`coverage_${stage}: ${detail}`);
    }
  }
  try {
    const observation = await navigate(session, fixture.url('probe'));
    if (!String(observation.snapshot).includes(openCoverLabel)) {
      throw Error('coverage_probe_control_unobserved');
    }
    await attempt('foreground_request', async () => {
      await foreground();
    });
    await attempt('foreground_sample', () =>
      fixture.measure('foreground', [probe], signal),
    );
    await attempt('popup', async () => {
      await session.action('tab_click', {
        target: { role: 'button', name: openCoverLabel },
      });
      await waitFor(
        () => !!cover.next,
        10_000,
        signal,
        'coverage_popup_page_not_ready',
      );
      const tabs = await session.tabs();
      const popup = tabs.find(({ url }) => url === fixture.url('cover'));
      const opener = tabs.find(({ url }) => url === fixture.url('probe'));
      if (!popup || !opener || popup.tabId === opener.tabId) {
        throw Error('coverage_popup_not_registered');
      }
      popupId = popup.tabId;
      const observation = await session.action('tab_snapshot', {}, popupId);
      if (!String(observation.snapshot).includes(coverLabel)) {
        throw Error('coverage_popup_content_unobserved');
      }
      popupObserved = true;
      await foreground(popupId);
    });
    await attempt('covered_sample', () =>
      fixture.measure(
        'covered',
        popupObserved ? [probe, cover] : [probe],
        signal,
      ),
    );
    const closed = popupId;
    if (closed) {
      await attempt('popup_close', async () => {
        await session.action('tab_close', {}, closed);
        if ((await session.tabs()).some(({ tabId }) => tabId === closed)) {
          throw Error('coverage_popup_still_registered');
        }
      });
    }
    await attempt('foreground_return_request', async () => {
      await session.action('tab_snapshot');
      await foreground();
    });
    await attempt('foreground_return_sample', () =>
      fixture.measure('foreground-return', [probe], signal),
    );
  } finally {
    await fixture.stop();
  }
  const windows = conditions.map((condition) =>
    coverageEvidence(
      condition,
      probe.samples[condition],
      cover.samples[condition],
    ),
  );
  return {
    status:
      issues.length || windows.some(({ status }) => status !== 'verified')
        ? 'inconclusive'
        : 'verified',
    issues,
    targetMs: sampleMs,
    timerIntervalMs: timerMs,
    windows,
  };
}
