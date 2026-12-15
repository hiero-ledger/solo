// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import os from 'node:os';
import {inject, injectable} from 'tsyringe-neo';
import {InjectTokens} from '../../core/dependency-injection/inject-tokens.js';
import {patchInject} from '../../core/dependency-injection/container-helper.js';
import {SoloErrors} from '../../core/errors/solo-errors.js';
import {type SoloLogger} from '../../core/logging/solo-logger.js';
import {type HelmClient} from '../../integration/helm/helm-client.js';
import {type ReleaseItem} from '../../integration/helm/model/release/release-item.js';
import {type ReleaseHistoryItem} from '../../integration/helm/model/release/release-history-item.js';
import {type ReleaseRevision} from '../../integration/helm/model/release/release-revision.js';
import {SemanticVersion} from '../utils/semantic-version.js';
import {PathEx} from '../utils/path-ex.js';
import {FilePermissions} from '../utils/file-permissions.js';
import {type ChartMigration} from './chart-migration.js';
import {type ChartMigrationRegistry} from './chart-migration-registry.js';
import {type ChartMigrationRequest} from './chart-migration-request.js';
import {type ChartUpgradeValues} from './chart-upgrade-values.js';
import {ChartMigrationSession} from './chart-migration-session.js';

/**
 * Runs the chart migrations that apply to a `helm upgrade` around it: every `beforeUpgrade` hook, then the upgrade with
 * the values the migrations contributed, then every `afterUpgrade` hook. See {@link ChartMigration} for when a
 * migration applies.
 */
@injectable()
export class ChartMigrator {
  public constructor(
    @inject(InjectTokens.Helm) private readonly helm?: HelmClient,
    @inject(InjectTokens.SoloLogger) private readonly logger?: SoloLogger,
    @inject(InjectTokens.ChartMigrationRegistry) private readonly registry?: ChartMigrationRegistry,
  ) {
    this.helm = patchInject(helm, InjectTokens.Helm, this.constructor.name);
    this.logger = patchInject(logger, InjectTokens.SoloLogger, this.constructor.name);
    this.registry = patchInject(registry, InjectTokens.ChartMigrationRegistry, this.constructor.name);
  }

  /**
   * Upgrades a release, running the chart migrations that apply to it around the upgrade.
   *
   * @param request - the release, the target chart version and the values of the upgrade
   * @param upgradeChart - runs `helm upgrade` with the given values
   * @throws HelmChartMigrationFailedSoloError when a migration hook fails; the upgrade does not run if a
   *   `beforeUpgrade` hook fails
   */
  public async upgrade(
    request: ChartMigrationRequest,
    upgradeChart: (values: ChartUpgradeValues) => Promise<void>,
  ): Promise<void> {
    const session: ChartMigrationSession | undefined = await this.createSession(request);
    const migrations: ChartMigration[] = session
      ? this.registry
          .migrationsFor(session.chartName)
          .filter((migration: ChartMigration): boolean =>
            ChartMigrator.applies(migration, session.currentVersion, session.targetVersion),
          )
          // eslint-disable-next-line unicorn/no-array-sort
          .sort(ChartMigrator.byBoundary)
      : [];

    if (migrations.length === 0) {
      await upgradeChart({valueArguments: request.chartValues.toArguments(), reuseValues: request.reuseValues});
      return;
    }

    this.logger.info(
      `Applying chart migrations to release '${request.releaseName}' ` +
        `(${session.currentVersion} -> ${session.targetVersion}): ` +
        migrations.map((migration: ChartMigration): string => migration.name).join(', '),
    );

    for (const migration of migrations) {
      await this.runHook(migration, request, (): Promise<void> => migration.beforeUpgrade(session));
    }

    await this.upgradeWithMigratedValues(request, session, upgradeChart);

    for (const migration of migrations) {
      if (migration.afterUpgrade) {
        await this.runHook(migration, request, (): Promise<void> => migration.afterUpgrade(session));
      }
    }
  }

  /**
   * Creates the session of an upgrade of a deployed release, or returns undefined when no migration can apply: none is
   * registered, the release has no deployed revision, or either chart version is unknown.
   *
   * Migrations are matched on the deployed chart's name rather than the chart reference of the upgrade, which may be
   * an alias, an OCI URL or a local directory.
   */
  private async createSession(request: ChartMigrationRequest): Promise<ChartMigrationSession | undefined> {
    if (this.registry.migrations.length === 0) {
      return undefined;
    }

    const targetVersion: SemanticVersion<string> | undefined = ChartMigrator.parseVersion(request.targetVersion);
    if (!targetVersion) {
      this.logger.debug(
        `Skipping chart migrations for release '${request.releaseName}': target chart version '${request.targetVersion}' is not a semantic version`,
      );
      return undefined;
    }

    const releases: ReleaseItem[] = await this.helm.listReleases(false, request.namespace.name, request.kubeContext);
    const latest: ReleaseItem | undefined = releases.find(
      (item: ReleaseItem): boolean => item.name === request.releaseName,
    );
    if (!latest) {
      this.logger.debug(`Skipping chart migrations for release '${request.releaseName}': the release is not installed`);
      return undefined;
    }

    // undefined when the latest revision is the deployed one, which `helm get values` reads without --revision
    const deployedFromHistory: ReleaseHistoryItem | undefined = latest.deployed
      ? undefined
      : await this.findDeployedRevision(request, latest);
    const deployed: ReleaseRevision | undefined = latest.deployed ? latest : deployedFromHistory;
    const currentVersion: SemanticVersion<string> | undefined = ChartMigrator.parseVersion(deployed?.chartVersion);
    if (!deployed || !currentVersion) {
      this.logger.debug(
        `Skipping chart migrations for release '${request.releaseName}': no deployed chart version (chart: '${deployed?.chart}')`,
      );
      return undefined;
    }

    return new ChartMigrationSession(
      this.helm,
      request,
      deployed.chartName ?? '',
      currentVersion,
      targetVersion,
      deployedFromHistory?.revision,
    );
  }

  /**
   * Finds the newest deployed revision of a release whose latest revision is not deployed, typically because an upgrade
   * failed. `helm list` reports that failed revision, which already names the target chart, but Helm upgrades from the
   * deployed revision and `--reuse-values` reuses its values, so the migrations must run from it as well.
   */
  private async findDeployedRevision(
    request: ChartMigrationRequest,
    latest: ReleaseRevision,
  ): Promise<ReleaseHistoryItem | undefined> {
    const history: ReleaseHistoryItem[] = await this.helm.releaseHistory(
      request.releaseName,
      request.namespace.name,
      request.kubeContext,
    );

    let deployed: ReleaseHistoryItem | undefined;
    for (const revision of history) {
      if (revision.deployed && (!deployed || revision.revision > deployed.revision)) {
        deployed = revision;
      }
    }

    this.logger.debug(
      `The latest revision of release '${request.releaseName}' is ${latest.status} (chart: '${latest.chart}'); ` +
        (deployed
          ? `running chart migrations from deployed revision ${deployed.revision} (chart: '${deployed.chart}')`
          : 'it has no deployed revision'),
    );

    return deployed;
  }

  private async upgradeWithMigratedValues(
    request: ChartMigrationRequest,
    session: ChartMigrationSession,
    upgradeChart: (values: ChartUpgradeValues) => Promise<void>,
  ): Promise<void> {
    const valuesDirectory: string | undefined = session.hasValues
      ? fs.mkdtempSync(PathEx.join(os.tmpdir(), 'solo-chart-migration-'))
      : undefined;

    try {
      if (valuesDirectory) {
        FilePermissions.restrictToOwner(valuesDirectory, true);
      }

      await upgradeChart({
        valueArguments: [
          ...(valuesDirectory ? session.writeValueFiles(valuesDirectory) : []),
          ...request.chartValues.toArguments(),
        ],
        reuseValues: request.reuseValues && !session.carriesReleaseValues,
      });
    } finally {
      if (valuesDirectory) {
        // the files hold the release's secrets and are only needed while Helm reads them
        fs.rmSync(valuesDirectory, {recursive: true, force: true});
      }
    }
  }

  private async runHook(
    migration: ChartMigration,
    request: ChartMigrationRequest,
    hook: () => Promise<void>,
  ): Promise<void> {
    try {
      await hook();
    } catch (error) {
      throw new SoloErrors.system.helmChartMigrationFailed(migration.name, request.releaseName, error);
    }
  }

  /** A migration applies when the deployed version lies in its range and the upgrade crosses the end of the range. */
  private static applies(
    migration: ChartMigration,
    currentVersion: SemanticVersion<string>,
    targetVersion: SemanticVersion<string>,
  ): boolean {
    return migration.range.contains(currentVersion) && targetVersion.greaterThanOrEqual(migration.range.end);
  }

  /** Orders migrations by the boundary they cross, so values are rewritten oldest boundary first. */
  private static byBoundary(left: ChartMigration, right: ChartMigration): number {
    return left.range.end.compare(right.range.end) || left.range.begin.compare(right.range.begin);
  }

  private static parseVersion(version: string | undefined): SemanticVersion<string> | undefined {
    if (!version) {
      return undefined;
    }

    try {
      return new SemanticVersion<string>(version);
    } catch {
      // not a semantic version (e.g. a chart tag such as 'latest'): no migration range can contain or cross it
      return undefined;
    }
  }
}
