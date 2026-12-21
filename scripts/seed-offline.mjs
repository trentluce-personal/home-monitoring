import neo4j from 'neo4j-driver';
import { backlogSchemaStatements } from '../apps/api/src/backlog-schema.ts';
import { hashPassword } from '../apps/api/src/auth.ts';

const uri = process.env.OFFLINE_NEO4J_URI ?? 'bolt://127.0.0.1:17687';
const user = process.env.OFFLINE_NEO4J_USER ?? 'neo4j';
const password = process.env.OFFLINE_NEO4J_PASSWORD ?? 'forge-offline-dev';
const database = process.env.OFFLINE_NEO4J_DATABASE ?? 'neo4j';

const projects = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'The Forge', createdAt: '2026-11-01T09:00:00.000Z', seed: 'offline-demo' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Home Lab', createdAt: '2026-11-02T10:00:00.000Z', seed: 'offline-demo' },
];

const tags = [
  { id: '33333333-3333-4333-8333-333333333333', name: 'frontend', nameKey: 'frontend', color: 'blue', createdAt: '2026-11-01T09:05:00.000Z', seed: 'offline-demo' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'backend', nameKey: 'backend', color: 'teal', createdAt: '2026-11-01T09:06:00.000Z', seed: 'offline-demo' },
  { id: '55555555-5555-4555-8555-555555555555', name: 'urgent', nameKey: 'urgent', color: 'red', createdAt: '2026-11-01T09:07:00.000Z', seed: 'offline-demo' },
  { id: '66666666-6666-4666-8666-666666666666', name: 'research', nameKey: 'research', color: 'purple', createdAt: '2026-11-01T09:08:00.000Z', seed: 'offline-demo' },
];

const tasks = [
  {
    id: '77777777-7777-4777-8777-777777777771',
    projectId: projects[0].id,
    title: 'Ship offline dev mode',
    description: 'Local Neo4j with seeded demo data for working away from home.',
    priority: 'high',
    dueDate: '2026-12-01',
    dueTime: '09:00',
    status: 'in_progress',
    tagIds: [tags[0].id, tags[2].id],
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-24T16:30:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777772',
    projectId: projects[0].id,
    title: 'Seed Neo4j demo data',
    description: 'Projects, tags, and tasks that make the board useful immediately.',
    priority: 'medium',
    dueDate: '2026-11-28',
    dueTime: null,
    status: 'done',
    tagIds: [tags[1].id],
    createdAt: '2026-11-18T09:15:00.000Z',
    updatedAt: '2026-11-23T11:00:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777773',
    projectId: projects[0].id,
    title: 'Design VS Code workspace',
    description: 'Embed code-server and keep the OpenCode extension available.',
    priority: 'low',
    dueDate: null,
    dueTime: null,
    status: 'backlog',
    tagIds: [tags[0].id],
    createdAt: '2026-11-19T10:30:00.000Z',
    updatedAt: '2026-11-19T10:30:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777774',
    projectId: projects[0].id,
    title: 'Review Graph ingestion conventions',
    description: 'Soft delete, idempotent upserts, and an IngestionRun record.',
    priority: 'medium',
    dueDate: '2026-12-03',
    dueTime: '14:00',
    status: 'backlog',
    tagIds: [tags[3].id],
    createdAt: '2026-11-21T13:00:00.000Z',
    updatedAt: '2026-11-21T13:00:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777775',
    projectId: projects[1].id,
    title: 'Back up Neo4j',
    description: 'Keep dated dumps and copy the latest one off-host.',
    priority: 'high',
    dueDate: '2026-11-30',
    dueTime: '00:00',
    status: 'done',
    tagIds: [tags[1].id, tags[2].id],
    createdAt: '2026-11-10T07:45:00.000Z',
    updatedAt: '2026-11-24T00:10:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777776',
    projectId: projects[1].id,
    title: 'Write onboarding notes',
    description: 'A short map of the homelab services and where their data lives.',
    priority: 'low',
    dueDate: null,
    dueTime: null,
    status: 'backlog',
    tagIds: [tags[3].id],
    createdAt: '2026-11-12T15:20:00.000Z',
    updatedAt: '2026-11-12T15:20:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777777',
    projectId: projects[1].id,
    title: 'Fix tag color picker',
    description: 'Keep the palette readable in both themes.',
    priority: 'medium',
    dueDate: '2026-12-05',
    dueTime: '11:30',
    status: 'in_progress',
    tagIds: [tags[0].id],
    createdAt: '2026-11-22T09:00:00.000Z',
    updatedAt: '2026-11-25T08:15:00.000Z',
    seed: 'offline-demo',
  },
  {
    id: '77777777-7777-4777-8777-777777777778',
    projectId: projects[1].id,
    title: 'Plan home lab network',
    description: 'Document the switch, VLANs, and tunnel routes.',
    priority: 'low',
    dueDate: null,
    dueTime: null,
    status: 'backlog',
    tagIds: [tags[1].id, tags[3].id],
    createdAt: '2026-11-15T18:00:00.000Z',
    updatedAt: '2026-11-15T18:00:00.000Z',
    seed: 'offline-demo',
  },
];

const demoWorkspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const demoTaskId = '77777777-7777-4777-8777-777777777771';
const demoTaskSlug = 'offline-demo';
const demoBranch = `agent/${demoTaskId}/${demoTaskSlug}`;
const demoWorkspace = {
  id: demoWorkspaceId,
  name: demoTaskSlug,
  nameKey: demoTaskSlug,
  containerName: `forge-agent-${demoWorkspaceId}`,
  folder: '/workspace/home-monitoring',
  repoFullName: 'trentluce-personal/home-monitoring',
  repoBranch: demoBranch,
  reposJson: JSON.stringify([{
    fullName: 'trentluce-personal/home-monitoring',
    branch: demoBranch,
    folder: '/workspace/home-monitoring',
  }]),
  taskId: demoTaskId,
  taskSlug: demoTaskSlug,
  now: '2026-12-01T00:00:00.000Z',
};
const offlineOwner = {
  id: '99999999-9999-4999-8999-999999999999',
  username: 'offline',
  usernameKey: 'offline',
  role: 'owner',
  firstName: 'Offline',
  lastName: 'Owner',
  email: 'offline@forge.local',
  now: '2026-12-01T00:00:00.000Z',
};
const offlineOwnerPassword = process.env.OFFLINE_OWNER_PASSWORD ?? 'forge-offline-owner';
const offlineOwnerPasswordHash = await hashPassword(offlineOwnerPassword);

const driver = neo4j.driver(uri, neo4j.auth.basic(user, password), {
  disableLosslessIntegers: true,
  connectionTimeout: 10_000,
});

try {
  const session = driver.session({ database });
  try {
    for (const statement of backlogSchemaStatements) await session.run(statement);
    await session.executeWrite(async (transaction) => {
      await transaction.run("MATCH (n) WHERE n.seed = 'offline-demo' DETACH DELETE n");
      await transaction.run(`
        UNWIND $rows AS row
        MERGE (p:BacklogProject {id: row.id})
        SET p.name = row.name, p.createdAt = row.createdAt, p.seed = row.seed
      `, { rows: projects });
      await transaction.run(`
        UNWIND $rows AS row
        MERGE (g:BacklogTag {id: row.id})
        SET g.name = row.name, g.nameKey = row.nameKey, g.color = row.color,
            g.createdAt = row.createdAt, g.seed = row.seed
      `, { rows: tags });
      await transaction.run(`
        UNWIND $rows AS row
        MATCH (p:BacklogProject {id: row.projectId})
        MERGE (t:BacklogTask {id: row.id})
        SET t.projectId = row.projectId, t.title = row.title,
            t.description = row.description, t.priority = row.priority,
            t.dueDate = row.dueDate, t.dueTime = row.dueTime,
            t.status = row.status, t.createdAt = row.createdAt,
            t.updatedAt = row.updatedAt, t.seed = row.seed
        MERGE (t)-[:IN_PROJECT]->(p)
      `, { rows: tasks });
      await transaction.run(`
        UNWIND $rows AS row
        MATCH (t:BacklogTask {id: row.id})
        UNWIND row.tagIds AS tagId
        MATCH (g:BacklogTag {id: tagId})
        MERGE (t)-[:TAGGED_WITH]->(g)
      `, { rows: tasks });
      await transaction.run(`
        MERGE (w:AgentWorkspace {id:$id})
        SET w.name=$name, w.nameKey=$nameKey, w.description='',
            w.containerName=$containerName, w.folder=$folder,
            w.repoFullName=$repoFullName, w.repoBranch=$repoBranch,
            w.reposJson=$reposJson,
            w.harnessRepoFullName=$repoFullName, w.harnessRepoBranch=$repoBranch,
            w.taskId=$taskId, w.taskSlug=$taskSlug,
            w.opencodePort=41000, w.previewPort=41001,
            w.createdAt=$now, w.updatedAt=$now, w.lastOpenedAt=$now,
            w.seed='offline-demo'
      `, demoWorkspace);
      const existingOwner = await transaction.run(`
        MATCH (u:ForgeUser)
        WHERE u.usernameKey = $usernameKey AND coalesce(u.seed, '') <> 'offline-demo'
        RETURN u.id AS id LIMIT 1
      `, { usernameKey: offlineOwner.usernameKey });
      if (existingOwner.records.length === 0) {
        await transaction.run(`
          MERGE (u:ForgeUser {id:$id})
          SET u.username=$username, u.usernameKey=$usernameKey,
              u.passwordHash=$passwordHash, u.role=$role,
              u.firstName=$firstName, u.lastName=$lastName, u.email=$email,
              u.disabledAt=null, u.mustChangePassword=false,
              u.createdAt=$now, u.updatedAt=$now, u.lastLoginAt=null,
              u.seed='offline-demo'
        `, { ...offlineOwner, passwordHash: offlineOwnerPasswordHash });
      }
    });
    const counts = await session.run(`
      MATCH (p:BacklogProject {seed: 'offline-demo'})
      WITH count(p) AS projects
      MATCH (t:BacklogTask {seed: 'offline-demo'})
      WITH projects, count(t) AS tasks
      MATCH (g:BacklogTag {seed: 'offline-demo'})
      WITH projects, tasks, count(g) AS tags
      OPTIONAL MATCH (w:AgentWorkspace {seed: 'offline-demo'})
      WITH projects, tasks, tags, count(w) AS workspaces
      OPTIONAL MATCH (u:ForgeUser {seed: 'offline-demo'})
      RETURN projects, tasks, tags, workspaces, count(u) AS users
    `);
    console.log('Offline demo data seeded:', counts.records[0]?.toObject());
    console.log(`Offline demo workspace: ${demoWorkspaceId} (task ${demoTaskId}/${demoTaskSlug})`);
  } finally {
    await session.close();
  }
} finally {
  await driver.close();
}
