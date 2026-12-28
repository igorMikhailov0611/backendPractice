import { ADMIN_ROLE, USER_ROLE } from '@/modules/rbac/rbac-bootstrap';

export const TRANSFORMATIONS_PERMISSION = 'transformations';

/** Common doc 1.1, the action table. `*_any` = another user's data. */
export const TRANSFORMATION_ACTIONS = [
  'convert',
  'history',
  'history_any',
  'download',
  'download_any',
] as const;

export type TransformationAction = (typeof TRANSFORMATION_ACTIONS)[number];

export interface RoleSeed {
  role: string;
  /** false = the module is not ready without this role; true = skip the grant when it's absent. */
  optional: boolean;
  /** `'all'` = an `all_actions` grant, which also covers actions added later. */
  actions: 'all' | readonly TransformationAction[];
}

/** Common doc 1.1: "`user` receives convert, history, download. `admin`, if it exists, every action." */
export const TRANSFORMATION_ROLE_SEEDS: readonly RoleSeed[] = [
  {
    role: USER_ROLE,
    optional: false,
    actions: ['convert', 'history', 'download'],
  },
  { role: ADMIN_ROLE, optional: true, actions: 'all' },
];
