import { giveGrant, boxRole, grantsOfBox, ROLES_DIR } from '@tarfa/box/role';
import { boxPaths } from '@tarfa/box/vm';
import type { BoxGrantsPort } from '../application/box-grant-requests';

/** The box package's role records and grants on this host (packages/box README, "Grants"). */
export class HostBoxGrants implements BoxGrantsPort {
  constructor(
    private readonly warn: (message: string) => void,
    private readonly rolesDir = ROLES_DIR,
    private readonly paths: { boxRolesDir: string; grantsDir: string } = boxPaths(),
  ) {}

  offers(box: string): ReturnType<BoxGrantsPort['offers']> {
    const dirs = { rolesDir: this.rolesDir, recordsDir: this.paths.boxRolesDir };
    const role = boxRole(dirs.recordsDir, box);
    if (role === undefined) return { grants: {} };
    const grants = grantsOfBox(dirs, box, this.warn);
    return { role, grants: Object.fromEntries(Object.entries(grants).map(([name, g]) => [name, { label: g.label, maxMinutes: g.maxMinutes }])) };
  }

  async give(box: string, grant: string, minutes: number): Promise<Date> {
    const given = await giveGrant({ rolesDir: this.rolesDir, recordsDir: this.paths.boxRolesDir, grantsDir: this.paths.grantsDir }, box, grant, minutes, new Date());
    return given.expires;
  }
}
