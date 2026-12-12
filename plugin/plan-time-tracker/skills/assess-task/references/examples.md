# Примеры плановой оценки ATLM

## Пример исходных признаков

Для каждого примера приведены условия учебного плана, известные до запуска, и полный `agentTask`. Переносите в свою оценку только значения, подтверждённые её источниками. [Правила заполнения](features.md)

```text
# Проверить сохранение и чтение ревизии оценки

## Этап 1. Выполнить локальную проверку MCP
Один ИИ-агент запускает готовый интеграционный тест на локальном стенде. Фикстура уже выдаёт доступ владельца, план и digest требований. Код Worker и тест изучены, стенд готов. Модель и уровень рассуждения в параметрах сеанса не указаны.
Приёмка записи — SaveTaskAssessment создаёт первую ревизию одной тестовой оценки и возвращает её номер. Приёмка чтения — отдельный GetTaskAssessment по ID возвращает ту же ревизию с сохранёнными признаками.
Объём ограничен этим тестом. Изменения кода и контрактов, миграция, публикация, независимое ревью и изучение новых технологий в план не входят.
```

```json
{
  "schemaVersion": "agent-task-v4",
  "workUnits": [
    {"id": "verify-revision", "kind": "VERIFY", "description": "Проверить запись и чтение ревизии через MCP", "evidence": "План задаёт два критерия приёмки одной ревизии оценки."}
  ],
  "doneBoundary": "LOCAL_VERIFIED",
  "reuseLevel": 3,
  "components": [],
  "contracts": [],
  "systemBoundaries": [
    {
      "id": "tracker-api",
      "name": "MCP трекера",
      "contractControl": "OWNED",
      "role": "API",
      "evidence": "Инструменты SaveTaskAssessment и GetTaskAssessment объявлены в worker/transport/index.js этого проекта.",
      "operations": [
        {
          "id": "read-revision",
          "description": "Прочитать сохранённую ревизию оценки по ID",
          "evidence": "Готовый тест вызывает существующий GetTaskAssessment один раз и сверяет номер и признаки по критерию чтения.",
          "action": "READ", "work": "USE", "contractState": "KNOWN",
          "retryPolicy": "NOT_REQUIRED", "idempotency": "NOT_APPLICABLE", "recovery": "NOT_REQUIRED",
          "authType": "OTHER", "accessState": "AVAILABLE",
          "verificationScenarioIds": ["read-back"]
        },
        {
          "id": "save-revision",
          "description": "Сохранить первую ревизию оценки",
          "evidence": "Готовый тест создаёт ревизию 1 штатным SaveTaskAssessment. Команда сохраняет квитанцию по commandId и возвращает исходный результат при точном повторе.",
          "action": "WRITE", "work": "USE", "contractState": "KNOWN",
          "retryPolicy": "EXISTING", "idempotency": "EXISTING", "recovery": "EXISTING",
          "authType": "OTHER", "accessState": "AVAILABLE",
          "verificationScenarioIds": ["save-first"]
        }
      ]
    }
  ],
  "migrationEntities": [],
  "dataVolumeBand": "LE_1K",
  "requirementsUncertainty": 0,
  "solutionUncertainty": 0,
  "diagnosisState": "NOT_APPLICABLE",
  "scopeChangeRisk": 0,
  "learningTargets": [],
  "verificationKinds": ["INTEGRATION"],
  "verificationScenarios": [
    {"id": "read-back", "description": "GetTaskAssessment возвращает ревизию 1 и исходные признаки по ID", "evidence": "Критерий чтения требует сверить результат отдельного запроса."},
    {"id": "save-first", "description": "SaveTaskAssessment подтверждает создание ревизии 1", "evidence": "Критерий записи требует сверить номер в результате команды."}
  ],
  "verificationReadiness": "READY",
  "requiredReviewPasses": 0,
  "environmentReadiness": "READY",
  "accessReadiness": "AVAILABLE",
  "deploymentTargets": [],
  "execution": {
    "mode": "AI_AGENT", "modelId": null, "reasoningEffort": null, "environmentId": "local",
    "plannedParallelAgents": 1, "codebaseFamiliarity": "MAPPED"
  },
  "evidence": {
    "components": "По плану исполнитель запускает готовый тест на существующем Worker.",
    "contracts": "Оба инструмента вызываются с опубликованными схемами без изменения API.",
    "migrationEntities": "Фикстура создаёт тестовую оценку, преобразование существующих сущностей исключено планом.",
    "learningTargets": "Код и тест уже изучены, этап обучения отсутствует в согласованном объёме.",
    "deploymentTargets": "Приёмка завершается на локальном стенде.",
    "doneBoundary": "План завершается после локальной интеграционной проверки.",
    "reuseLevel": "Оба вызова и проверки результата уже реализованы в готовом тесте.",
    "dataVolumeBand": "Сценарий сохраняет и читает одну тестовую оценку.",
    "requirementsUncertainty": "Для каждого вызова указан ожидаемый результат.",
    "solutionUncertainty": "План указывает готовый тест, который выполняет оба вызова.",
    "diagnosisState": "Задача проверяет контракт, поиск причины сбоя в план не входит.",
    "scopeChangeRisk": "В плане зафиксированы одна оценка и два критерия приёмки.",
    "verificationKinds.INTEGRATION": "Тест вызывает MCP и проверяет результат через Worker с изолированной базой.",
    "verificationReadiness": "Интеграционный тест готов к запуску.",
    "requiredReviewPasses": "В объёме учебного плана явно исключено независимое ревью.",
    "environmentReadiness": "До запуска подтверждена готовность локального стенда.",
    "accessReadiness": "Тестовая фикстура предоставляет доступ владельца.",
    "systemBoundaries[tracker-api].operations[read-revision].authType": "requireOwner проверяет идентификатор владельца от платформы. Для GetTaskAssessment его передаёт локальная фикстура tracker-db.mjs.",
    "systemBoundaries[tracker-api].operations[save-revision].authType": "requireOwner проверяет идентификатор владельца от платформы. Для SaveTaskAssessment его передаёт локальная фикстура tracker-db.mjs.",
    "execution.mode": "План поручен ИИ-агенту.",
    "execution.environmentId": "Рабочая среда исполнителя по плану — локальный стенд.",
    "execution.plannedParallelAgents": "В плане назначен один исполнитель.",
    "execution.codebaseFamiliarity": "До оценки изучены Worker и фикстура."
  },
  "unknownReasons": {
    "execution.modelId": {"reason": "Модель исполнителя не указана", "checkedSource": "Параметры сеанса из условий примера"},
    "execution.reasoningEffort": {"reason": "Уровень рассуждения не указан", "checkedSource": "Параметры сеанса из условий примера"}
  }
}
```

Здесь запись и отдельное чтение проходят через одну границу. Ожидаемые `readCount`, `writeCount` и `writeRatio` равны 1, 1 и 0,5.

## Пример без системных границ

```text
# Проверить разбор даты

## Этап 1. Выполнить модульный тест parseDate
Один ИИ-агент локально запускает готовый модульный тест чистой функции parseDate. Критерий приёмки — для 2026-04-13 получить год 2026, месяц 4 и день 13. Код функции и тест прочитаны, среда и файлы доступны. Модель и уровень рассуждения в параметрах сеанса не указаны.
Приёмка ограничена этим результатом. Правки, внешние сервисы, сохранённые данные, публикация, независимое ревью и изучение новых технологий в объём не входят.
```

```json
{
  "schemaVersion": "agent-task-v4",
  "workUnits": [
    {"id": "verify-date", "kind": "VERIFY", "description": "Проверить разбор календарной даты", "evidence": "Этап 1 требует выполнить готовый тест parseDate."}
  ],
  "doneBoundary": "LOCAL_VERIFIED",
  "reuseLevel": 3,
  "components": [],
  "contracts": [],
  "systemBoundaries": [],
  "migrationEntities": [],
  "dataVolumeBand": "NONE",
  "requirementsUncertainty": 0,
  "solutionUncertainty": 0,
  "diagnosisState": "NOT_APPLICABLE",
  "scopeChangeRisk": 0,
  "learningTargets": [],
  "verificationKinds": ["UNIT"],
  "verificationScenarios": [
    {"id": "parse-date", "description": "Сверить год, месяц и день для входа 2026-04-13", "evidence": "В критерии приёмки перечислены все три ожидаемых значения."}
  ],
  "verificationReadiness": "READY",
  "requiredReviewPasses": 0,
  "environmentReadiness": "READY",
  "accessReadiness": "AVAILABLE",
  "deploymentTargets": [],
  "execution": {
    "mode": "AI_AGENT", "modelId": null, "reasoningEffort": null, "environmentId": "local",
    "plannedParallelAgents": 1, "codebaseFamiliarity": "MAPPED"
  },
  "evidence": {
    "components": "Объём этапа ограничен запуском уже написанного теста.",
    "contracts": "Сигнатура parseDate и существующий тест остаются прежними по условиям плана.",
    "systemBoundaries": "Проверяемая функция преобразует строку в памяти без обращения к сервису или хранилищу.",
    "migrationEntities": "В тест передаётся строка в памяти.",
    "learningTargets": "Код изучен, отдельное обучение исключено из объёма.",
    "deploymentTargets": "Локальный результат модульного теста завершает план.",
    "doneBoundary": "Приёмка требует результата локального модульного теста.",
    "reuseLevel": "План указывает готовый тест конкретной функции.",
    "dataVolumeBand": "Функция работает с одной строкой в памяти и не затрагивает сохранённые записи.",
    "requirementsUncertainty": "Вход и три ожидаемых значения зафиксированы в плане.",
    "solutionUncertainty": "Для этого входа уже есть готовый модульный тест.",
    "diagnosisState": "Цель этапа — проверить известное поведение функции.",
    "scopeChangeRisk": "Приёмка ограничена одним входом и одним проверяемым результатом.",
    "verificationKinds.UNIT": "В плане указан изолированный тест чистой функции.",
    "verificationReadiness": "Тест прочитан и готов к запуску.",
    "requiredReviewPasses": "Условия плана исключают независимое ревью.",
    "environmentReadiness": "Локальная тестовая среда готова до начала работы.",
    "accessReadiness": "Файлы функции и теста доступны исполнителю.",
    "execution.mode": "В условиях плана указан ИИ-агент.",
    "execution.environmentId": "Тест запускается на локальной машине исполнителя.",
    "execution.plannedParallelAgents": "Для этапа назначен один агент.",
    "execution.codebaseFamiliarity": "До оценки прочитаны функция и тест."
  },
  "unknownReasons": {
    "execution.modelId": {"reason": "Модель исполнителя не указана", "checkedSource": "Параметры сеанса из условий примера"},
    "execution.reasoningEffort": {"reason": "Уровень рассуждения не указан", "checkedSource": "Параметры сеанса из условий примера"}
  }
}
```

Ожидаемые `readCount`, `writeCount` и `writeRatio` равны нулю. Локальный модульный тест представлен в `verificationScenarios`.

## Запрос сохранения оценки

Для первого запуска передайте `SaveTaskAssessment` оценку каждого этапа отдельно. Подставьте новый UUID команды и серии, `planId`, `stepId` выбранного этапа и `currentRequirementsDigest` из чтения его требований до анализа. Передайте выбранный `agentTask` целиком в `payload.context.agentTask`. Ниже показан общий для примеров конверт.

```json
{
  "schemaVersion": 1,
  "commandId": "5368fca7-b77c-4cd0-8b2a-dba1325f3d9e",
  "expectedVersion": 0,
  "payload": {
    "assessmentId": "f513207e-8847-4266-bd47-01ae4d39cf0c",
    "stepId": "e3d53000-f32f-4f66-96b5-c25a8453a896",
    "planId": "0d37118e-0c7f-497e-afc4-b2dc6184b23a",
    "expectedRequirementsDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "phase": "planning",
    "context": {},
    "method": {"id": "qualitative", "version": "1", "scale": "Описательная оценка сложности"},
    "complexity": {"status": "UNKNOWN", "value": null, "rationale": "Числовая сложность отдельно не оценивалась."},
    "unknowns": [],
    "assumptions": [],
    "dependencies": [],
    "forecast": {
      "status": "UNKNOWN", "metric": "STEP_ACTIVE", "lowerMs": null, "upperMs": null,
      "confidence": "UNKNOWN", "basis": "Прогноз рассчитывает сервер.", "sampleCount": 0
    },
    "sources": [],
    "approach": {
      "description": "Выполнить локальный тест и сверить результаты с критериями приёмки плана.",
      "rationale": "Для каждого критерия в плане указан готовый локальный тест."
    },
    "predictionRequest": {"method": "ATLM", "methodVersion": 1}
  }
}
```

Прочитайте результат через `GetTaskAssessment` с `planId` и `stepId` в `latestAssessment.serverEstimation`. Исправляйте признаки только по прямому поручению пользователя. Передайте прежний `assessmentId`, `latestAssessment.revision` в `expectedVersion` и `payload.userDirected:true`. Поле `payload.reason` необязательно. Перед первым запуском проверьте готовность плана через `GetSavedEstimate`.

## Один план с разной неопределённостью этапов

При поиске причины нестабильного сбоя укажите наблюдаемое состояние диагностики и факты, влияющие на solutionUncertainty. В этапе правки заранее согласованного текста подсказки укажите известные место правки, формулировку и проверку. Для каждого этапа самостоятельно определите solutionUncertainty, requirementsUncertainty и scopeChangeRisk по его требованиям. Проверка составной поставки может иметь собственный этап и свои операции.
