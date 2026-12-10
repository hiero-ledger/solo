// SPDX-License-Identifier: Apache-2.0

/** A revision of a Helm release, as `helm list` (its latest revision) or `helm history` reports it. */
export abstract class ReleaseRevision {
  /** The status of a revision that is the release's current, successfully deployed one. */
  public static readonly DEPLOYED_STATUS: string = 'deployed';

  /** Matches the version that Helm appends to the chart name: `<chart name>-<version>`. */
  private static readonly CHART_VERSION_SUFFIX: RegExp = /-(v?\d+\.\d+\.\d+(?:[+-][\w+.-]*)?)$/;

  /** The chart the revision was installed from, as `<chart name>-<version>`. */
  public abstract readonly chart: string;

  /** The status of the revision, such as `deployed`, `failed`, `superseded` or `pending-upgrade`. */
  public abstract readonly status: string;

  /** Whether this is the release's current, successfully deployed revision. */
  public get deployed(): boolean {
    return this.status === ReleaseRevision.DEPLOYED_STATUS;
  }

  /**
   * The version of the chart the revision was installed from, parsed from {@link chart}.
   *
   * @returns the chart version, or undefined when {@link chart} does not end in a semantic version
   */
  public get chartVersion(): string | undefined {
    return ReleaseRevision.CHART_VERSION_SUFFIX.exec(this.chart ?? '')?.[1];
  }

  /**
   * The name of the chart the revision was installed from (`name` in its `Chart.yaml`), parsed from {@link chart}.
   *
   * @returns the chart name, or undefined when {@link chart} does not end in a semantic version
   */
  public get chartName(): string | undefined {
    const match: RegExpExecArray | null = ReleaseRevision.CHART_VERSION_SUFFIX.exec(this.chart ?? '');
    return match ? this.chart.slice(0, match.index) : undefined;
  }
}
