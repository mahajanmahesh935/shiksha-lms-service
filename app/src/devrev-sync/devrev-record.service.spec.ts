import { DevRevApiError } from './devrev.client';
import {
  DevRevRecordService,
  ParentMissingError,
} from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import {
  DevRevLeafType,
  DevRevSync,
  DevRevSyncStatus,
} from './entities/devrev-sync.entity';

function config(env: Record<string, string> = {}): DevRevSyncConfig {
  const values: Record<string, string> = {
    DEVREV_SYNC_ENABLED: 'true',
    DEVREV_API_TOKEN: 'token',
    ...env,
  };
  return new DevRevSyncConfig({ get: (key: string) => values[key] } as any);
}

/** In-memory DevRevSync repository. */
function repository() {
  const rows: DevRevSync[] = [];
  return {
    rows,
    findOne: jest.fn(
      async ({ where }) =>
        rows.find(
          (r) =>
            r.leafType === where.leafType && r.externalId === where.externalId,
        ) ?? null,
    ),
    create: jest.fn((data) => ({ ...data }) as DevRevSync),
    save: jest.fn(async (row: DevRevSync) => {
      if (!rows.includes(row)) rows.push(row);
      return row;
    }),
  };
}

const conflict = () =>
  new DevRevApiError(
    '409',
    'custom-objects.create',
    409,
    false,
    null,
    null,
    null,
  );
const notFound = () =>
  new DevRevApiError(
    '404',
    'custom-objects.update',
    404,
    false,
    null,
    null,
    null,
  );

const upsert = {
  leafType: DevRevLeafType.ALP_ENROLLMENT,
  uniqueKey: 'ALPE:u:c',
  externalId: 'u:c',
  title: 'u · c',
  fields: { alp_progress: 40, external_id: 'u:c' },
  userId: 'u',
  cohortId: 'c',
};

describe('DevRevRecordService', () => {
  let client: { post: jest.Mock };
  let repo: ReturnType<typeof repository>;
  const service = (env: Record<string, string> = {}) =>
    new DevRevRecordService(client as any, config(env), repo as any);

  beforeEach(() => {
    client = { post: jest.fn() };
    repo = repository();
  });

  describe('upsertCustomObject', () => {
    it('updates the record the user service created, sending only LMS fields and no title', async () => {
      client.post.mockImplementation(async (endpoint) =>
        endpoint === 'custom-objects.list'
          ? { result: [{ id: 'don:enr' }] }
          : { id: 'don:enr' },
      );
      const { devrevId, row } = await service().upsertCustomObject(upsert);
      expect(devrevId).toBe('don:enr');
      expect(client.post.mock.calls.map((c) => c[0])).toEqual([
        'custom-objects.list',
        'custom-objects.update',
      ]);
      const body = client.post.mock.calls[1][1];
      expect(body).not.toHaveProperty('title');
      expect(body.custom_fields).toEqual({
        tnt__alp_progress: 40,
        tnt__external_id: 'u:c',
      });
      expect(row.status).toBe(DevRevSyncStatus.SYNCED);
    });

    it('creates the record with a title when it does not exist yet', async () => {
      client.post.mockImplementation(async (endpoint) =>
        endpoint === 'custom-objects.list'
          ? { result: [] }
          : { custom_object: { id: 'don:new' } },
      );
      const { devrevId } = await service().upsertCustomObject(upsert);
      expect(devrevId).toBe('don:new');
      expect(client.post.mock.calls[1]).toEqual([
        'custom-objects.create',
        expect.objectContaining({
          leaf_type: 'alp_enrollment',
          unique_key: 'ALPE:u:c',
          title: 'u · c',
        }),
      ]);
    });

    it('updates after a conflicting create', async () => {
      let lists = 0;
      client.post.mockImplementation(async (endpoint) => {
        if (endpoint === 'custom-objects.list')
          return { result: lists++ === 0 ? [] : [{ id: 'don:raced' }] };
        if (endpoint === 'custom-objects.create') throw conflict();
        return { id: 'don:raced' };
      });
      expect((await service().upsertCustomObject(upsert)).devrevId).toBe(
        'don:raced',
      );
    });

    it('makes no call when the payload is unchanged', async () => {
      client.post.mockImplementation(async (endpoint) =>
        endpoint === 'custom-objects.list'
          ? { result: [{ id: 'don:enr' }] }
          : { id: 'don:enr' },
      );
      await service().upsertCustomObject(upsert);
      client.post.mockClear();
      await service().upsertCustomObject(upsert);
      expect(client.post).not.toHaveBeenCalled();
    });

    it('finds the record again when it was deleted in DevRev', async () => {
      repo.rows.push({
        leafType: DevRevLeafType.ALP_ENROLLMENT,
        externalId: 'u:c',
        devrevId: 'don:gone',
        status: DevRevSyncStatus.FAILED,
      } as DevRevSync);
      client.post.mockImplementation(async (endpoint, body) => {
        if (endpoint === 'custom-objects.update' && body.id === 'don:gone')
          throw notFound();
        if (endpoint === 'custom-objects.list') return { result: [] };
        return { id: 'don:again' };
      });
      expect((await service().upsertCustomObject(upsert)).devrevId).toBe(
        'don:again',
      );
    });

    it('marks schema errors REJECTED and network errors FAILED', async () => {
      client.post.mockRejectedValueOnce(
        new DevRevApiError(
          'bad',
          'custom-objects.list',
          400,
          false,
          null,
          null,
          null,
          'field_not_in_schema',
        ),
      );
      await expect(service().upsertCustomObject(upsert)).rejects.toThrow();
      expect(repo.rows[0].status).toBe(DevRevSyncStatus.REJECTED);

      client.post.mockRejectedValueOnce(
        new DevRevApiError(
          'down',
          'custom-objects.list',
          503,
          true,
          null,
          null,
          null,
        ),
      );
      await expect(service().upsertCustomObject(upsert)).rejects.toThrow();
      expect(repo.rows[0].status).toBe(DevRevSyncStatus.FAILED);
      expect(repo.rows[0].attempts).toBe(2);
    });
  });

  describe('parents', () => {
    it('finds the Rev User by external_ref and remembers it', async () => {
      client.post.mockResolvedValue({ rev_users: [{ id: 'don:revu' }] });
      expect(await service().resolveRevUser('u')).toBe('don:revu');
      client.post.mockClear();
      expect(await service().resolveRevUser('u')).toBe('don:revu');
      expect(client.post).not.toHaveBeenCalled();
    });

    it('waits for the user service by default instead of creating parents', async () => {
      client.post.mockResolvedValue({ result: [] });
      await expect(service().resolveRevUser('u')).rejects.toBeInstanceOf(
        ParentMissingError,
      );
      await expect(service().resolveCohort('c')).rejects.toBeInstanceOf(
        ParentMissingError,
      );
      expect(client.post.mock.calls.map((c) => c[0])).toEqual([
        'rev-users.list',
        'custom-objects.list',
      ]);
    });

    it('creates key-field-only parents when allowed', async () => {
      client.post.mockImplementation(async (endpoint) =>
        endpoint.endsWith('.list') ? { result: [] } : { id: 'don:stub' },
      );
      const records = service({ DEVREV_SYNC_CREATE_PARENTS: 'true' });
      expect(await records.resolveCohort('c')).toBe('don:stub');
      expect(client.post).toHaveBeenCalledWith(
        'custom-objects.create',
        expect.objectContaining({
          unique_key: 'COHT:c',
          custom_fields: { tnt__external_id: 'c', tnt__cohort_id: 'c' },
        }),
      );
    });
  });
});
