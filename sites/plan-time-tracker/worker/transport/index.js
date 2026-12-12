import {
  AppError,
  STEP_STATUSES,
  TRACKER_COMMANDS,
  TRACKER_READ_TOOLS,
  TRACKER_VERSION,
  TRACKER_VERSIONED_COMMANDS,
  WRITE_COMMANDS,
  appError,
  assertExactKeys,
  bodyJson,
  checkTimeZone,
  dbFirst,
  ensureOwner,
  isPlainRecord,
  isPlanDocumentCommand,
  json,
  mapDbError,
  messageFor,
  requireOwner,
  validateOrigin,
} from '../shared/index.js';
import { ATLM_TOOL_SCHEMAS } from '../atlm/sample.js';
import { executeAtlmTool } from '../atlm/forecast.js';
import { readAtlmIssuedHistory, readAtlmModelEvidenceCases, readAtlmModelRevisions } from '../atlm/model-evidence.js';
import { ATLM_REVISION_LIMITS, ATLM_REVISION_TOOL_SCHEMAS, executeAtlmRevisionTool } from '../atlm/revisions.js';
import { scheduleAtlmSampleRefresh } from '../atlm/sample-refresh.js';
import {
  MAX_PLAN_PAGE_SIZE,
  PLAN_STATUSES,
  assessmentPayloadSchema,
  buildAnalytics,
  buildStepAnalytics,
  estimationHistorySchema,
  executeCommand,
  getAssessmentSchema,
  listPlans,
  readAssessment,
  readCommandReceipt,
  readEstimationHistory,
  readPlan,
  readPlanExecutionSnapshot,
  readTrackerCapabilities,
} from '../tracker/index.js';

function validatePublicCommand(envelope) {
  if (!WRITE_COMMANDS.has(envelope?.commandType) && !TRACKER_COMMANDS.has(envelope?.commandType))
    throw appError('VALIDATION_ERROR', 'Неизвестная команда.');
  const payload = envelope?.payload;
  if (!isPlainRecord(payload)) return;
  const fields = {
    CreatePlan: [
      'planId',
      'title',
      'description',
      'acceptanceCriteria',
      'planCreatedAt',
      'observationUnit','schedule','planText',
      'sourceReference',
    ],
    UpdatePlanMetadata: [
      'planId',
      'title',
      'description',
      'acceptanceCriteria',
      'planCreatedAt',
      'reason',
      'confirmDateAnomaly',
      'observationUnit','schedule','planText',
      'stepEdits',
    ],
    StartPlan: ['planId'],
    PausePlan: ['planId', 'reason'],
    ResumePlan: ['planId'],
    FinishPlan: ['planId', 'completionNote', 'allowIncomplete', 'reason'],
    DeletePlan: ['planId', 'reason'],
    RestorePlan: ['planId', 'reason'],
  }[envelope.commandType];
  if (fields) assertExactKeys(payload, new Set(fields), 'payload');
}

function publicView(value) {
  if (Array.isArray(value)) return value.map(publicView);
  if (!value || typeof value !== 'object') return value;
  const hidden = new Set([
    'repositories',
    'commits',
    'commitConflicts',
    'repositoryId',
    'repositoryIds',
    'repositoryRefs',
    'repository_id',
    'revisionSha',
    'revision_sha',
    'testedSha',
    'tested_sha',
    'baseRevisionSha',
    'base_revision_sha',
    'commitPolicy',
    'pushPolicy',
    'commit_policy',
    'push_policy',
    'gitEvidence',
  ]);
  const result = {};
  for (const [key, item] of Object.entries(value))
    if (!hidden.has(key))
      result[key] = key === 'assessment' && item?.formatVersion === 1 ? item : publicView(item);
  return result;
}

function atlmQuery(url, allowed, required = []) {
  const args = {};
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || Object.hasOwn(args, key) || !value || value.length > 512)
      throw appError('VALIDATION_ERROR', 'Недопустимые параметры запроса к реестру моделей.');
    if (key === 'limit' && !/^[1-9][0-9]?$/.test(value))
      throw appError('VALIDATION_ERROR', 'Размер страницы должен быть от 1 до 50.');
    args[key] = key === 'limit' ? Number(value) : value;
  }
  if (required.some(key => !Object.hasOwn(args, key)))
    throw appError('VALIDATION_ERROR', 'Укажите обязательные параметры запроса к реестру моделей.');
  return args;
}

function modelRevisionIdFromPath(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw appError('VALIDATION_ERROR', 'Недопустимый идентификатор ревизии.');
  }
  if (!/^[!-~]{1,128}$/.test(id))
    throw appError('VALIDATION_ERROR', 'Недопустимый идентификатор ревизии.');
  return id;
}

async function apiRoute(request, env, url, channel, now, clock = () => now, ctx) {
  validateOrigin(request);
  const identity = requireOwner(request);
  if (!env.DB) throw appError('INTERNAL_ERROR', 'D1 binding DB не настроен.', 503);
  if (request.method === 'GET' && url.pathname === '/api/whoami')
    return json({ userId: identity.ownerId, email: identity.email, serverNow: now });
  if (request.method === 'GET' && url.pathname === '/api/settings') {
    const settings = await dbFirst(
      env.DB,
      'SELECT timezone,locale FROM owners WHERE owner_id=?',
      identity.ownerId,
    );
    return json({ timezone: settings?.timezone ?? 'UTC', locale: settings?.locale ?? 'en' });
  }
  if (request.method === 'POST' && url.pathname === '/api/settings') {
    await ensureOwner(env.DB, identity, now);
    const body = await bodyJson(request);
    const zone = checkTimeZone(body.timezone);
    await env.DB.prepare('UPDATE owners SET timezone=? WHERE owner_id=?')
      .bind(zone, identity.ownerId)
      .run();
    return json({ timezone: zone });
  }
  if (request.method === 'GET' && url.pathname === '/api/plans') {
    const filter = {};
    const view = url.searchParams.get('view');
    if (view !== null && view !== 'cards')
      throw appError('VALIDATION_ERROR', 'Неизвестное представление списка планов.');
    for (const key of url.searchParams.keys())
      if (!['statuses', 'limit', 'cursor', 'deleted', 'view'].includes(key))
        throw appError('VALIDATION_ERROR', 'Неизвестный фильтр списка планов.');
    if (url.searchParams.has('statuses'))
      filter.statuses = url.searchParams.get('statuses').split(',');
    if (url.searchParams.has('limit')) filter.limit = Number(url.searchParams.get('limit'));
    if (url.searchParams.has('cursor')) filter.cursor = url.searchParams.get('cursor');
    if (url.searchParams.has('deleted')) {
      if (!['true', 'false'].includes(url.searchParams.get('deleted')))
        throw appError('VALIDATION_ERROR', 'deleted должен быть true или false.');
      filter.deleted = url.searchParams.get('deleted') === 'true';
    }
    return json(await listPlans(env.DB, identity.ownerId, now, filter, view === 'cards'));
  }

  if (request.method === 'GET' && url.pathname === '/api/tracker/capabilities')
    return json(publicToolReferences(await readTrackerCapabilities(env.DB, identity.ownerId)));
  if (request.method === 'GET' && url.pathname === '/api/tracker/model-revisions') {
    const view = url.searchParams.get('view');
    if (view === 'issued-history') {
      const args = atlmQuery(url, ['view', 'from', 'to', 'timeZone', 'cursor', 'limit'], ['from', 'to', 'timeZone']);
      return json(await readAtlmIssuedHistory(env.DB, identity.ownerId, args, now));
    }
    if (view === 'detail') {
      const args = atlmQuery(url, ['view', 'modelRevisionId'], ['modelRevisionId']);
      if(args.modelRevisionId.startsWith('step:'))return json(await executeAtlmRevisionTool(env.DB,identity,'ListModelRevisions',{schemaVersion:1,...args},now,clock));
      if (!/^[!-~]{1,128}$/.test(args.modelRevisionId))
        throw appError('VALIDATION_ERROR', 'Недопустимый идентификатор ревизии.');
      return json(await readAtlmModelRevisions(env.DB, identity.ownerId, args, now));
    }
    if (view === 'list' || view === 'activations') {
      const args = atlmQuery(url, ['view', 'cursor', 'limit','observationUnit']);
      if(args.observationUnit!==undefined)return json(await executeAtlmRevisionTool(env.DB,identity,'ListModelRevisions',{schemaVersion:1,...args},now,clock));
      return json(await readAtlmModelRevisions(env.DB, identity.ownerId, args, now));
    }
    throw appError('VALIDATION_ERROR', 'Неизвестное представление реестра моделей.');
  }
  const evidenceMatch = url.pathname.match(/^\/api\/tracker\/model-revisions\/([^/]+)\/evidence\/cases$/);
  if (request.method === 'GET' && evidenceMatch) {
    const args = atlmQuery(url, ['source', 'evidenceId', 'cursor', 'limit'], ['source', 'evidenceId']);
    if (!['issued', 'evaluation'].includes(args.source))
      throw appError('VALIDATION_ERROR', 'Неизвестный источник отчёта.');
    const id = modelRevisionIdFromPath(evidenceMatch[1]);
    return json(await readAtlmModelEvidenceCases(env.DB, identity.ownerId, id, args, now));
  }
  if (request.method === 'POST' && url.pathname === '/api/tracker/assessment')
    return json(await readAssessment(env.DB, identity.ownerId, await bodyJson(request), now));
  if (request.method === 'POST' && url.pathname === '/api/tracker/atlm-estimate')
    return json(
      await executeAtlmTool(
        env.DB,
        identity.ownerId,
        'CalculateAtlmEstimate',
        await bodyJson(request),
        now,
        clock,
      ),
    );
  const atlmPlanMatch = url.pathname.match(/^\/api\/tracker\/plans\/([^/]+)\/estimate$/);
  if (request.method === 'GET' && atlmPlanMatch) {
    if (url.search) throw appError('VALIDATION_ERROR', 'Plan estimate accepts only planId.');
    return json(
      await executeAtlmTool(
        env.DB,
        identity.ownerId,
        'GetPlanEstimate',
        { planId: decodeURIComponent(atlmPlanMatch[1]) },
        now,
        clock,
      ),
    );
  }
  const stepAnalyticsMatch = url.pathname.match(/^\/api\/analytics\/plans\/([^/]+)\/steps$/);
  if (request.method === 'GET' && stepAnalyticsMatch)
    return json(
      await buildStepAnalytics(
        env.DB,
        identity.ownerId,
        decodeURIComponent(stepAnalyticsMatch[1]),
        {
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          timeZone: url.searchParams.get('timeZone'),
          asOf: url.searchParams.get('asOf') ?? undefined,
        },
        now,
      ),
    );
  if (request.method === 'POST' && url.pathname === '/api/tracker/estimation-history')
    return json(
      await readEstimationHistory(env.DB, identity.ownerId, await bodyJson(request), now),
    );
  const trackerReceiptMatch = url.pathname.match(/^\/api\/tracker\/commands\/([^/]+)$/);
  if (request.method === 'GET' && trackerReceiptMatch)
    return json(
      await readCommandReceipt(
        env.DB,
        identity.ownerId,
        decodeURIComponent(trackerReceiptMatch[1]),
      ),
    );
  const executionMatch = url.pathname.match(/^\/api\/tracker\/plans\/([^/]+)\/execution$/);
  if (request.method === 'GET' && executionMatch)
    return json(
      await readPlanExecutionSnapshot(
        env.DB,
        identity.ownerId,
        decodeURIComponent(executionMatch[1]),
        now,
      ),
    );
  if (request.method === 'GET' && url.pathname.startsWith('/api/plans/')) {
    const planId = decodeURIComponent(url.pathname.slice('/api/plans/'.length));
    return json({
      plan: await readPlan(
        env.DB,
        identity.ownerId,
        planId,
        now,
        url.searchParams.get('includeEvents') !== 'false',
      ),
      serverNow: now,
    });
  }
  if (request.method === 'POST' && url.pathname === '/api/commands') {
    await ensureOwner(env.DB, identity, now);
    const envelope = await bodyJson(request, isPlanDocumentCommand);
    validatePublicCommand(envelope);
    const result = await executeCommand(env.DB, identity, envelope, channel, now);
    if (result.applied && (WRITE_COMMANDS.has(envelope.commandType) || envelope.commandType === 'SetStepStatus'))
      scheduleAtlmSampleRefresh(env.DB, identity.ownerId, now, ctx, clock);
    return json(result);
  }
  if (request.method === 'GET' && url.pathname === '/api/analytics') {
    if (url.searchParams.has('repositoryId'))
      throw appError('VALIDATION_ERROR', 'Фильтр удален из текущего контракта.');
    return json(
      await buildAnalytics(
        env.DB,
        identity.ownerId,
        {
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          timeZone:
            url.searchParams.get('timeZone') ||
            (
              await dbFirst(
                env.DB,
                'SELECT timezone FROM owners WHERE owner_id=?',
                identity.ownerId,
              )
            )?.timezone ||
            'UTC',
        },
        now,
      ),
    );
  }
  throw appError('NOT_FOUND', 'Маршрут не найден.', 404);
}

const TOOL_NAMES = [
  'CreatePlan',
  'GetPlan',
  'ListPlans',
  'StartPlan',
  'PausePlan',
  'ResumePlan',
  'FinishPlan',
  'DeletePlan',
  'RestorePlan',
  'UpdatePlanMetadata',
  'GetTimeReport',
  ...TRACKER_READ_TOOLS,
  ...TRACKER_COMMANDS,
  ...Object.keys(ATLM_REVISION_TOOL_SCHEMAS),
];

const MCP_PUBLIC_NAMES = Object.freeze({
  UpdatePlanMetadata: 'UpdatePlan',
  GetTrackerCapabilities: 'GetTrackerInfo',
  GetPlanExecutionSnapshot: 'GetPlanProgress',
  GetCommandReceipt: 'GetCommandResult',
  CalculateAtlmEstimate: 'EstimatePlanTime',
  GetPlanEstimate: 'GetSavedEstimate',
  RecordAssessment: 'SaveTaskAssessment',
  GetAssessment: 'GetTaskAssessment',
  GetEstimationHistory: 'GetTimeHistory',
});

const MCP_INTERNAL_NAMES = Object.freeze(
  Object.fromEntries(
    Object.entries(MCP_PUBLIC_NAMES).map(([oldName, newName]) => [newName, oldName]),
  ),
);

function publicToolReferences(value) {
  if (typeof value === 'string') return MCP_PUBLIC_NAMES[value] || value;
  if (Array.isArray(value)) return value.map(publicToolReferences);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, publicToolReferences(item)]),
    );
  return value;
}

const MCP_DESCRIPTIONS = Object.freeze({
  CreatePlan: 'Создать план в статусе PLANNED. Передайте в planText полный Markdown хотя бы с одним заголовком этапа. Оценивайте каждый этап отдельно.',
  GetPlan: 'Прочитать сохранённый Markdown, метаданные, статус, версию и рабочие интервалы плана.',
  ListPlans: 'Прочитать планы владельца. Фильтры statuses и deleted ограничивают выборку. Для следующей страницы передайте nextCursor как cursor.',
  UpdatePlanMetadata: 'Изменить метаданные, весь planText или выбранные этапы через stepEdits. Для каждой команды выберите один режим. Правка документа доступна до первого запуска.',
  StartPlan: 'Начать учёт времени PLANNED-плана и зафиксировать исходные прогнозы OLS, Ridge и Bayesian. Сначала проверьте, что GetSavedEstimate возвращает assessmentReadiness.status=READY.',
  PausePlan: 'Закрыть активный интервал RUNNING-плана и перевести его в PAUSED.',
  ResumePlan: 'Открыть новый активный интервал PAUSED-плана и перевести его в RUNNING.',
  FinishPlan: 'Завершить план со всеми этапами в DONE. Для явного завершения с незавершёнными этапами передайте allowIncomplete:true и reason.',
  DeletePlan: 'Переместить план в удалённые по просьбе пользователя. Для RUNNING-плана закрыть активный интервал и перевести выполняемые этапы в BLOCKED.',
  RestorePlan: 'Восстановить удалённый план с сохранённым статусом. Для продолжения учёта времени используйте отдельную команду.',
  GetTrackerCapabilities: 'Прочитать возможности и ограничения трекера. Полная схема признаков, включая вложенные поля и допустимые значения, находится в assessments.atlm.agentTaskSchema.',
  GetPlanExecutionSnapshot: 'Прочитать план, его версию, текущие этапы и их версии, а также готовность к запуску и завершению.',
  GetCommandReceipt: 'Прочитать сохранённую квитанцию команды по commandId.',
  SetStepStatus: 'Изменить статус этапа RUNNING-плана по версии этапа. Выбирайте PENDING, RUNNING, BLOCKED или DONE. RUNNING открывает интервал этапа, остальные статусы закрывают его.',
  CalculateAtlmEstimate: 'Предпросмотр времени этапа до запуска по planId, stepId и признакам этапа. Сопоставьте отдельно проверяемые операции с ветками плана и критериями приёмки. Покажите OLS, Ridge и Bayesian из forecastsByEngine в этом порядке. Пометьте основной метод по pointEngine. Каждому недоступному методу укажите причину. Историческую медиану и интервал основного прогноза показывайте отдельно. Схема доступна в GetTrackerInfo.',
  GetPlanEstimate: 'Прочитать прогнозы OLS, Ridge и Bayesian из forecastsByEngine и assessmentReadiness. Для PLANNED возвращает текущий расчёт, после первого запуска возвращает исходный снимок, после правки также current с пересчитанными этапами и итогом. При выводе пометьте основной метод по serverEstimation.pointEngine. Историческую медиану и интервал основного прогноза показывайте отдельно. Перед запуском сверьте readCount, writeCount и writeRatio в assessmentReadiness.operations с операциями плана. READY подтверждает пригодность входа для запуска.',
  RecordAssessment: 'Изменять существующие признаки или сохранять их после запуска можно только по прямому поручению пользователя. Для этого передайте userDirected:true и predictionRequest, возьмите latestAssessment.payload и revision из GetTaskAssessment. Не создавайте новую серию взамен существующей. Сохранить оценку этапа по planId и stepId с currentRequirementsDigest из GetTaskAssessment, переданным как expectedRequirementsDigest. Для ATLM передайте context.agentTask по схеме из GetTrackerInfo и predictionRequest, чтобы сохранить три рассчитанных метода и идентификатор ревизии модели. Сверьте ветки плана с операциями и укажите для каждой источник и сценарий проверки результата. Для новой серии используйте expectedVersion=0, для ревизии передайте тот же assessmentId, номер текущего состояния как expectedVersion. Правка заменяет признаки этапа без истории.',
  GetAssessment: 'Прочитать latestAssessment (revision, payload.context.agentTask, serverEstimation) или null, текущие требования и currentRequirementsDigest для этапа по planId и stepId. Для чтения сохранённой ревизии передайте planId и assessmentId, при необходимости укажите revision. assessment.forecastsByEngine содержит три результата этой ревизии. Для рассчитанного прогноза время и модель указаны в assessment.serverEstimation.',
  GetEstimationHistory: 'Прочитать оценки и фактическое время в миллисекундах по выбранным планам и этапам, включая сохранённые ATLM-прогнозы каждой ревизии оценки. Для цели с stepId поля stepActiveMs, firstMeasuredAt и measurementQuality относятся к этапу. planActiveMs, calendarMs и pausedMs относятся к родительскому плану. Для следующей страницы передайте те же asOf и throughSequence, а nextAfterSequence передайте как afterSequence.',
  GetTimeReport: 'Прочитать фактическое время за период в миллисекундах. totalActiveMs и activeByDay объединяют пересекающиеся интервалы, sumPlanActiveMs суммирует время по планам.',
  CreateTrainingSnapshot: 'Для нового обучения по умолчанию начните со свежего снимка через mode:"create" с новым commandId. При продолжении запуска или по явному указанию пользователя используйте сохранённый снимок или датасет. Снимок содержит исходные данные для проверки учителем. Режим mode:"repair" ставит указанные наблюдения в очередь по отдельному поручению на восстановление. В mode:"read" view:"list" показывает снимки, остальные виды требуют snapshotId. rows возвращает компактный перечень, download и filePart дают полный файл с доказательствами.',
  SaveDatasetRevision: 'Для v4 загрузите atlm-teacher-annotations-v2. На каждый план сохраните одно решение с groupId:null. Для завершённого неудалённого плана проверьте все признаки ACTUAL по коду и материалам работы. Получите GetTrackerInfo.assessments.atlm.registry.teacherDataset. Заполните признаки по схеме из featureSchemaPath. Для поля без подтверждённого значения используйте подстановку из featurePolicies или допустимое неизвестное значение по правилам схемы. Укажите основание. Добавьте или исправьте фактическое активное время через annotation.actualTime={actualMs,evidence}. Подтверждённый ноль допустим. Если время снимка верно, используйте его. При подтверждённых признаках и времени укажите ELIGIBLE, даже если в исходном наблюдении была ошибка. Для завершённого неудалённого плана сначала восстановите недостающие признаки и время по материалам работы. При нехватке данных уточните их у пользователя. Такой план можно сохранить EXCLUDED только по его явному решению. Добавьте USER_REQUESTED_SKIP по planId и ссылку на решение в exclusionEvidence.userDecision. Действующее явное решение можно указать повторно. Любой USER_REQUESTED_SKIP требует такого основания. Для статусного исключения укажите подходящую причину PLAN_DELETED или PLAN_NOT_COMPLETED. На prepare, putPart и commit сохраняйте одни и те же snapshotId, parentDatasetRevisionId, commandId и file. После SAVED выгрузите ревизию, сверьте состав строк и datasetDigest.',
  GetDatasetRevision: 'Найти ревизию с view:"list" и необязательным snapshotId. Остальные виды требуют datasetRevisionId. rows возвращает компактный перечень, полные строки и байты выгружаются через download и filePart. Для следующей страницы передайте nextCursor как cursor.',
  RegisterModelRevision: 'Сохранить пакет локального обучения с артефактом, отчётом и происхождением данных. На prepare, putPart и commit используйте неизменные datasetRevisionId, file и commandId. REGISTERED подтверждает сохранение пакета. Для v4 допуск ELIGIBLE означает, что ревизию можно активировать. Точность смотрите по выданным прогнозам в evidence. Активация выполняется отдельно по поручению.',
  ListModelRevisions: 'Через view:"list" прочитать список, активный указатель и версию активации. view:"detail" читает ревизию, качество каждого метода и сравнение на общей когорте, view:"activations" читает историю. Для download и filePart передайте modelRevisionId и один fileKind. По умолчанию BUNDLE, для выгрузки только артефакта укажите ARTIFACT. Для следующей страницы передайте nextCursor как cursor.',
  ActivateModelRevision: 'Назначить сохранённую ревизию по expectedActiveModelRevisionId и expectedActivationVersion из ListModelRevisions с view:"list". При MODEL_SOURCES_CHANGED соберите свежий снимок и заново проверьте изменившиеся данные перед обучением и регистрацией. При REQUIRES_EXPERIMENTAL_ACK или EXPERIMENTAL_CONFIRMATION_REQUIRED передайте acceptExperimental:true с явного согласия пользователя. Правило действует и для отката.',
});

function mcpTools() {
  const writeNames = new Set([...WRITE_COMMANDS, ...TRACKER_COMMANDS]);
  return TOOL_NAMES.map((name) => {
    let inputSchema = { type: 'object', additionalProperties: false };
    if (Object.hasOwn(ATLM_REVISION_TOOL_SCHEMAS, name))
      return {
        name,
        inputSchema: ATLM_REVISION_TOOL_SCHEMAS[name],
        annotations: {
          readOnlyHint: ['GetDatasetRevision', 'ListModelRevisions'].includes(name),
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      };
    if (Object.hasOwn(ATLM_TOOL_SCHEMAS, name))
      return {
        name,
        inputSchema: ATLM_TOOL_SCHEMAS[name],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      };
    if (name === 'GetPlan')
      inputSchema = {
        type: 'object',
        required: ['planId'],
        properties: { planId: { type: 'string', format: 'uuid' } },
        additionalProperties: false,
      };
    else if (name === 'ListPlans')
      inputSchema = {
        type: 'object',
        properties: {
          statuses: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            uniqueItems: true,
            items: { enum: PLAN_STATUSES },
          },
          limit: { type: 'integer', minimum: 1, maximum: MAX_PLAN_PAGE_SIZE, default: 50 },
          cursor: { type: 'string', maxLength: 200 },
          deleted: {
            type: 'boolean',
            default: false,
            description: 'true — только удалённые планы; false — только обычные',
          },
        },
        additionalProperties: false,
      };
    else if (name === 'GetTrackerCapabilities')
      inputSchema = { type: 'object', properties: {}, additionalProperties: false };
    else if (name === 'GetPlanExecutionSnapshot')
      inputSchema = {
        type: 'object',
        required: ['planId'],
        properties: { planId: { type: 'string', format: 'uuid' } },
        additionalProperties: false,
      };
    else if (name === 'GetCommandReceipt')
      inputSchema = {
        type: 'object',
        required: ['commandId'],
        properties: { commandId: { type: 'string', format: 'uuid' } },
        additionalProperties: false,
      };
    else if (name === 'GetTimeReport')
      inputSchema = {
        type: 'object',
        required: ['from', 'to', 'timeZone'],
        properties: {
          from: { type: 'string', format: 'date' },
          to: { type: 'string', format: 'date' },
          timeZone: { type: 'string' },
        },
        additionalProperties: false,
      };
    else if (name === 'GetAssessment') inputSchema = getAssessmentSchema;
    else if (name === 'GetEstimationHistory') inputSchema = estimationHistorySchema;
    else if (name === 'RecordAssessment')
      inputSchema = {
        type: 'object',
        additionalProperties: false,
        required: ['schemaVersion', 'commandId', 'expectedVersion', 'payload'],
        properties: {
          schemaVersion: { const: 1 },
          commandId: { type: 'string', format: 'uuid' },
          expectedVersion: { type: 'integer', minimum: 0 },
          payloadHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          payload: assessmentPayloadSchema,
        },
      };
    else if (writeNames.has(name)) {
      const required = ['schemaVersion', 'commandId', 'payload'];
      if (
        (WRITE_COMMANDS.has(name) && name !== 'CreatePlan') ||
        TRACKER_VERSIONED_COMMANDS.has(name)
      )
        required.push('expectedVersion');
      let payloadProperties = { planId: { type: 'string', format: 'uuid' } };
      let payloadRequired = ['planId'];
      let payloadAnyOf;
      if (name === 'SetStepStatus') {
        payloadProperties = {
          stepId: { type: 'string', format: 'uuid' },
          status: { enum: STEP_STATUSES },
        };
        payloadRequired = ['stepId', 'status'];
      } else if (name === 'CreatePlan') {
        payloadProperties = {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          planText: {
            type: 'string',
            minLength: 1,
            description:
              'Полный Markdown плана с заголовками этапов. Сервер создаёт этапы из заголовков.',
          },
          description: { type: 'string', maxLength: 20000 },
          acceptanceCriteria: { type: 'string', maxLength: 20000 },
          planCreatedAt: {
            oneOf: [
              {
                type: 'object',
                required: ['precision', 'value', 'timeZone'],
                properties: {
                  precision: { const: 'instant' },
                  value: { type: 'string', format: 'date-time' },
                  timeZone: { type: 'string' },
                },
                additionalProperties: false,
              },
              {
                type: 'object',
                required: ['precision', 'on', 'timeZone'],
                properties: {
                  precision: { const: 'dateOnly' },
                  on: { type: 'string', format: 'date' },
                  timeZone: { type: 'string' },
                },
                additionalProperties: false,
              },
            ],
          },
        };
        payloadRequired = ['title', 'planCreatedAt'];
      } else if (name === 'UpdatePlanMetadata') {
        payloadProperties = {
          planId: { type: 'string', format: 'uuid' },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          planText: {
            type: 'string', minLength: 1,
            description: 'Полный Markdown неудалённого PLANNED-плана до первого запуска. Передавайте отдельно от метаданных и stepEdits.',
          },
          stepEdits: {
            type: 'array', minItems: 1,
            description: 'Правки существующих этапов неудалённого PLANNED-плана до первого запуска. Сервер обновляет этапы и общий Markdown.',
            items: {
              type: 'object', additionalProperties: false, required: ['stepId', 'markdown'],
              properties: {
                stepId: { type: 'string', format: 'uuid' },
                markdown: { type: 'string', minLength: 1, description: 'Весь этап с заголовком и прежним идентификатором.' },
              },
            },
          },
          description: { type: 'string', maxLength: 20000 },
          acceptanceCriteria: { type: 'string', maxLength: 20000 },
          planCreatedAt: {
            oneOf: [
              {
                type: 'object',
                required: ['precision', 'value', 'timeZone'],
                properties: {
                  precision: { const: 'instant' },
                  value: { type: 'string', format: 'date-time' },
                  timeZone: { type: 'string' },
                },
                additionalProperties: false,
              },
              {
                type: 'object',
                required: ['precision', 'on', 'timeZone'],
                properties: {
                  precision: { const: 'dateOnly' },
                  on: { type: 'string', format: 'date' },
                  timeZone: { type: 'string' },
                },
                additionalProperties: false,
              },
            ],
          },
          reason: { type: 'string', maxLength: 1000 },
          confirmDateAnomaly: { type: 'boolean' },
        };
        const metadata = ['title', 'description', 'acceptanceCriteria', 'planCreatedAt'];
        const documentFields = ['planText', 'stepEdits'];
        payloadAnyOf = [
          ...metadata.map(field => ({ required: [field], not: { anyOf: documentFields.map(key => ({ required: [key] })) } })),
          ...documentFields.map(field => ({
            required: [field],
            not: { anyOf: [...metadata, 'reason', 'confirmDateAnomaly', ...documentFields.filter(key => key !== field)]
              .map(key => ({ required: [key] })) },
          })),
        ];
      } else if (['DeletePlan', 'RestorePlan'].includes(name)) {
        payloadProperties.reason = { type: 'string', maxLength: 1000 };
      } else if (name === 'PausePlan') {
        payloadProperties.reason = { type: 'string', maxLength: 1000 };
      } else if (name === 'FinishPlan') {
        payloadProperties.completionNote = { type: 'string', maxLength: 2000 };
        payloadProperties.allowIncomplete = { type: 'boolean' };
        payloadProperties.reason = { type: 'string', minLength: 1, maxLength: 1000 };
      }
      if(['CreatePlan','UpdatePlanMetadata'].includes(name)){
        payloadProperties.observationUnit = { enum: ['STEP'] };
        payloadProperties.schedule={type:'object',properties:{mode:{enum:['UNKNOWN','SEQUENTIAL','GROUPS']},groups:{type:'array',items:{type:'array',items:{type:'object',properties:{stepId:{type:'string',format:'uuid'},ordinal:{type:'integer',minimum:1},offsetMs:{type:'integer',minimum:0}},additionalProperties:false}}}},required:['mode'],additionalProperties:false};
        if(payloadAnyOf)payloadAnyOf.push(...['observationUnit','schedule'].map(key=>({required:[key]})));
      }
      inputSchema = {
        type: 'object',
        required: required,
        properties: {
          schemaVersion: { const: 1 },
          commandId: { type: 'string', format: 'uuid' },
          expectedVersion: {
            type: 'integer',
            minimum: TRACKER_VERSIONED_COMMANDS.has(name) ? 1 : 0,
          },
          payloadHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          sourceReference: { type: 'string', maxLength: 2048 },
          payload: {
            type: 'object',
            required: payloadRequired,
            properties: payloadProperties,
            ...(payloadAnyOf ? { anyOf: payloadAnyOf } : {}),
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      };
    }
    return { name, inputSchema };
  }).map((tool) => ({
    ...tool,
    name: MCP_PUBLIC_NAMES[tool.name] || tool.name,
    description: MCP_DESCRIPTIONS[tool.name],
  }));
}

function unexpectedMcpErrorReason(error) {
  for (let current = error, depth = 0; current && depth < 3; current = current.cause, depth++) {
    const message = typeof current.message === 'string' ? current.message : '';
    if (current.name === 'TimeoutError') return 'DB_REQUEST_TIMEOUT';
    if (message.includes('too many terms in compound SELECT')) return 'D1_COMPOUND_SELECT_LIMIT';
    if (message.includes('D1 DB is overloaded.')) return 'D1_RESOURCE_LIMIT';
  }
  return 'UNEXPECTED_ERROR';
}

async function mcpRoute(request, env, now, ctx, clock = () => now) {
  if (request.method !== 'POST')
    return json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'POST required' } },
      405,
    );
  validateOrigin(request);
  const rpc = await bodyJson(
    request,
    (body) =>
      body?.method === 'tools/call' &&
      isPlanDocumentCommand({
        commandType: MCP_INTERNAL_NAMES[body.params?.name] || body.params?.name,
        payload: body.params?.arguments?.payload,
      }),
  );
  if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string')
    return json(
      {
        jsonrpc: '2.0',
        id: (rpc && rpc.id) || null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      },
      400,
    );
  const id = rpc.id == null ? null : rpc.id;
  if (rpc.method === 'initialize')
    return json({
      jsonrpc: '2.0',
      id: id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'plan-time-tracker', version: TRACKER_VERSION },
      },
    });
  if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
  if (rpc.method === 'ping') return json({ jsonrpc: '2.0', id: id, result: {} });
  if (rpc.method === 'tools/list')
    return json({ jsonrpc: '2.0', id: id, result: { tools: mcpTools() } });
  if (rpc.method !== 'tools/call')
    return json({ jsonrpc: '2.0', id: id, error: { code: -32601, message: 'Method not found' } });
  const identity = requireOwner(request);
  if (!env.DB)
    return json({
      jsonrpc: '2.0',
      id: id,
      result: { isError: true, content: [{ type: 'text', text: 'D1 binding DB не настроен.' }] },
    });
  const publicName = rpc.params && rpc.params.name;
  const name = MCP_INTERNAL_NAMES[publicName] || publicName;
  const args = (rpc.params && rpc.params.arguments) || {};
  const isRevisionTool = Object.hasOwn(ATLM_REVISION_TOOL_SCHEMAS, name);
  try {
    if (!TOOL_NAMES.includes(name))
      throw appError('FEATURE_REMOVED', 'Инструмент недоступен в текущем контракте.', 410);
    if (name === 'GetTimeReport' && Object.hasOwn(args, 'repositoryIds'))
      throw appError('VALIDATION_ERROR', 'Фильтр удален из текущего контракта.');
    if (WRITE_COMMANDS.has(name) || TRACKER_COMMANDS.has(name)) {
      validatePublicCommand({ ...args, commandType: name });
      await ensureOwner(env.DB, identity, now);
    }
    let result;
    if (isRevisionTool)
      result = await executeAtlmRevisionTool(env.DB, identity, name, rpc.params?.arguments, now, clock);
    else if (Object.hasOwn(ATLM_TOOL_SCHEMAS, name))
      result = await executeAtlmTool(
        env.DB,
        identity.ownerId,
        name,
        rpc.params?.arguments === undefined ? {} : rpc.params.arguments,
        now,
        clock,
      );
    else if (name === 'GetPlan')
      result = await readPlan(env.DB, identity.ownerId, args.planId, now);
    else if (name === 'GetAssessment')
      result = await readAssessment(env.DB, identity.ownerId, args, now);
    else if (name === 'GetEstimationHistory')
      result = await readEstimationHistory(env.DB, identity.ownerId, args, now);
    else if (name === 'ListPlans') result = await listPlans(env.DB, identity.ownerId, now, args);
    else if (name === 'GetTimeReport')
      result = await buildAnalytics(env.DB, identity.ownerId, args, now);
    else if (name === 'GetTrackerCapabilities')
      result = publicToolReferences(await readTrackerCapabilities(env.DB, identity.ownerId));
    else if (name === 'GetPlanExecutionSnapshot')
      result = await readPlanExecutionSnapshot(env.DB, identity.ownerId, args.planId, now);
    else if (name === 'GetCommandReceipt')
      result = await readCommandReceipt(env.DB, identity.ownerId, args.commandId);
    else if (WRITE_COMMANDS.has(name) || TRACKER_COMMANDS.has(name)) {
      const envelope = { ...args, schemaVersion: args.schemaVersion || 1, commandType: name };
      result = await executeCommand(env.DB, identity, envelope, 'mcp', now);
      if (result.applied && (WRITE_COMMANDS.has(name) || name === 'SetStepStatus'))
        scheduleAtlmSampleRefresh(env.DB, identity.ownerId, now, ctx, clock);
    } else throw appError('VALIDATION_ERROR', 'Неизвестный MCP tool.');
    const structuredContent = isRevisionTool ? result : publicView(result);
    let text;
    if (isRevisionTool && args.view === 'filePart') {
      text = 'Часть файла прочитана.';
    } else {
      text = JSON.stringify(structuredContent);
      if (isRevisionTool && new TextEncoder().encode(text).length > ATLM_REVISION_LIMITS.maxCompactResponseBytes)
        throw appError('SOURCE_UNAVAILABLE', 'Ответ реестра превысил допустимый размер.', 503, { retryable: false });
    }
    return json({
      jsonrpc: '2.0',
      id: id,
      result: {
        content: [{ type: 'text', text }],
        structuredContent,
      },
    });
  } catch (error) {
    const e =
      error instanceof AppError ? error : appError('INTERNAL_ERROR', 'Внутренняя ошибка.', 500);
    const requestId = crypto.randomUUID();
    if (!(error instanceof AppError)) {
      console.error(
        JSON.stringify({
          event: 'mcp_unexpected_error',
          tool: TOOL_NAMES.includes(name) ? name : 'UNKNOWN',
          requestId,
          reason: unexpectedMcpErrorReason(error),
        }),
      );
    }
    const body = {
      code: e.code,
      message: e.message,
      details: e.details || null,
      requestId,
      retryable:
        e.details && typeof e.details.retryable === 'boolean'
          ? e.details.retryable
          : ['RATE_LIMITED', 'SOURCE_UNAVAILABLE', 'INTERNAL_ERROR'].includes(e.code),
      retryAfter: e.details && e.details.retryAfter != null ? e.details.retryAfter : null,
    };
    return json({
      jsonrpc: '2.0',
      id: id,
      result: {
        isError: true,
        structuredContent: body,
        content: [{ type: 'text', text: JSON.stringify(body) }],
      },
    });
  }
}

function workerError(error) {
  const mapped = error instanceof AppError ? error : mapDbError(error);
  const e =
    mapped instanceof AppError
      ? mapped
      : appError('INTERNAL_ERROR', messageFor('INTERNAL_ERROR'), 500);
  const code = e.code || 'INTERNAL_ERROR';
  const requestId = crypto.randomUUID();
  const retryable =
    e.details && typeof e.details.retryable === 'boolean'
      ? e.details.retryable
      : ['RATE_LIMITED', 'SOURCE_UNAVAILABLE', 'INTERNAL_ERROR'].includes(code);
  const retryAfter = e.details && e.details.retryAfter != null ? e.details.retryAfter : null;
  return json(
    {
      error: {
        code: code,
        message: e.message || messageFor('INTERNAL_ERROR'),
        details: e.details || null,
        requestId: requestId,
        retryable: retryable,
        retryAfter: retryAfter,
      },
    },
    e.status || 500,
  );
}

export { apiRoute, mcpRoute, publicView, workerError };
