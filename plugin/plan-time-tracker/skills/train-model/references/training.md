# Локальное обучение

## Рецепт

Перед новым обучением для действующего трекера сверьте `version` в `package.json` каталога с тренером с `GetTrackerInfo.version`. Если копия GitHub отстаёт от опубликованного выпуска, используйте исходники действующей версии в Sites. В нативной копии Sites `package.json` и `scripts/train-atlm.mjs` находятся в корне. Автоматическая подготовка столбцов OLS доступна начиная с 0.12.4. Для точного архивного воспроизведения используйте версию тренера того запуска.

Для нового обучения по v4 запишите в `sites/plan-time-tracker` файл `recipe.json` с ID ревизии и digest исходного экспорта. `ALL_ELIGIBLE` включает все пригодные планы. Для точного воспроизведения используйте исходный файл рецепта.

```json
{
  "schemaVersion": 1,
  "recipeId": "atlm-teacher-hybrid-v4",
  "datasetRevisionId": "dataset-example",
  "datasetDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "ridgeLambda": 1,
  "selection": { "mode": "ALL_ELIGIBLE" }
}
```

```sh
node scripts/train-atlm.mjs --dataset /path/dataset.json --recipe /path/recipe.json --out /path/run
```

Необязательное поле `ridgeLambda` задаёт регуляризацию Ridge в рецепте v4. Принимается положительное конечное число. При отсутствии поля действует λ = 1. Эффективное значение записывается в `artifact.json → candidates.ridge.artifact.lambda`.

Для сравнения скопируйте рецепт в `recipe-lambda-1.json` и `recipe-lambda-10.json` и задайте соответствующие значения `ridgeLambda`. Используйте один экспорт датасета и отдельный выходной каталог для каждого запуска.

```sh
node scripts/train-atlm.mjs --dataset /path/dataset.json --recipe /path/recipe-lambda-1.json --out /path/run-lambda-1
node scripts/train-atlm.mjs --dataset /path/dataset.json --recipe /path/recipe-lambda-10.json --out /path/run-lambda-10
```

Оба запуска сохраняют локальные пакеты. Трекер продолжает выдавать прогнозы по активной ревизии.

## Проверить результат

При коде выхода `0` откройте `run.json`, `manifest.json`, `evaluation.json` и артефакт. Для v4 сверьте `manifest.json → provenance.fitRowIds` со всеми строками `ELIGIBLE` датасета. При точном воспроизведении сверьте этот список со списком исходного запуска. Для каждого `rowId` из `provenance.fitRowIds` найдите строку датасета. В `artifact.json → manifest` ей должна соответствовать одна запись с её `planId` и `sampleId`, равным `rowId`. Проверьте отсутствие лишних записей и совпадение `artifact.n` с длиной `provenance.fitRowIds`. При `2` прочитайте `run.json.reason` и диагностику. При `1` прочитайте код и сообщение ошибки. Для повтора полного запуска используйте те же байты входов и каталог. При `OUTPUT_DIR_CONFLICT` сохраните прежние файлы и укажите новый `--out`.

Рецепт v4 обучает финальную модель на всех подтверждённых строках. Даты и похожесть задач не делят этот набор. После активации качество показывает сводка прогнозов, зафиксированных при первом старте. Для сравнения с ними используется время, учтённое трекером по завершённым планам.

Передайте полный датасет с фактическими признаками, включая оба поля `authType` и `accessState`. Тренер OLS сам выбирает опорные категории, убирает постоянные столбцы и точные дубли. Если после этой подготовки столбцов больше, чем наблюдений, кандидат возвращает `INSUFFICIENT_DATA`. В остальных случаях QR-разложение выбирает линейно независимые столбцы. Проверьте `artifact.json → candidates.ols` отдельно от выбранного точечного метода. Для доступного кандидата `rank` совпадает с `p`. В `preprocessor.columns` хранятся столбцы прогноза, в `droppedColumns` — исключённые кандидаты. `olsReferenceLevels` фиксирует случаи, когда опорная категория отличается от первой в справочнике.

## Обучение ревизии STEP

Укажите schemaVersion 2, recipeId atlm-step-ridge-v1, datasetRevisionId и SHA-256 исходных байтов в datasetDigest. Тот же scripts/train-atlm.mjs создаёт проверяемые artifact.json, manifest.json, evaluation.json и registration.bundle.json. Сохраняйте границы групп по planId. Отдельно проверяйте суммарную ошибку на исходном расписании плана и ошибку собственного активного времени этапов.
