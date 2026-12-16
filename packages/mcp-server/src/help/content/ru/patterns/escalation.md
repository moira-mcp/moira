---
title: Паттерн эскалации
description: Обработка сбоев с вмешательством пользователя
---

## Назначение

Если та же причина возвращается без новых свидетельств, остановите автоматические повторы
даже до исчерпания лимита. Сохраните причину при паузе и смене исполнителя. Объясните, что
осталось сделать, кто может решить вопрос и при каком условии продолжить. Приостановите
зависимую работу и выпуск.

Примеры предполагают, что требуется новое решение пользователя и уведомление об ожидании
разрешено. Используйте действующий ответ или уже открытое ожидание. При запрете внешней связи
задайте [вопрос только в чате](/ru/docs/integration/agent-guide/#ожидание-пользователя).
Исключите переходы, которые вызовут уведомление или напоминание.

Примеры ниже — фрагменты, целевые ноды которых должны существовать в содержащем workflow. `current_iteration`, `validation_round` и `max_validation_rounds` нужны только действующей политике повторов; объявите их числовыми записями реестра с начальными default, как в паттерне цикла валидации. Выходы ошибок принадлежат `handle-error`, решение пользователя — ноде, получившей настоящий ответ.

`continue` и `skip` допустимы только для явно необязательного или допускающего отказ условия. Они не обходят обязательное ревью, согласование, доступ или границу внешнего эффекта. При таком блокере сохраняйте работу и эскалируйте. Сброс счётчика не разрешает повтор внешнего действия с неизвестным исходом.

## Эскалация при достижении лимита ограниченного цикла

Когда ограниченный цикл ([цикл валидации](/ru/docs/patterns/validation-loop/) или цикл исправления/повтора) достигает лимита итераций, ветвь лимита направляет к узлу запроса у пользователя. Она никогда не пропускает молча к следующей фазе — это скрывает неустранённые проблемы от пользователя.

В этом примере пользователь может снять необязательное условие или разрешить новый подход.
Число попыток само по себе не даёт оснований ни для одного из этих решений.

- **continue** фиксирует явное решение пользователя снять условие и сохраняет ограничение.
- **reset** начинает новый круг только при новых свидетельствах, исправлении или новой
  проверяемой гипотезе. При таком возврате поручите исполнителю до исправления прочитать
  `ask-user-limit.basis` и сопоставить основание с прежними попытками.

```mermaid
flowchart LR
    F[fix] --> V[validate]
    V -->|clean| N[next phase]
    V -->|new grounds| C{count < max?}
    V -->|no progress| H[Hold dependent work]
    C -->|under-limit| F
    C -->|default| A[ask-user-limit]
    A --> D{decision}
    D -->|continue| N[next phase]
    D -->|reset with new grounds| R[reset counter = 0]
    R --> F
```

Решение фиксируется enum из двух вариантов:

```json
{
  "type": "agent-directive",
  "id": "ask-user-limit",
  "directive": "After {{max_validation_rounds}} rounds, {{validate-result.issues_count}} issues remain. Show the current findings, their impact, options and your recommendation. Ask once in chat. Offer continue only for an optional condition the user may waive. Offer reset only if a new observation or correction could resolve the cause. Otherwise keep the step open. Record the decision and its basis.",
  "humanGate": { "label": "Decide how to handle unresolved findings" },
  "completionCondition": "The user waived only an optional condition or authorized a retry on a changed basis.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "decision": { "type": "string", "enum": ["continue", "reset"] },
      "basis": { "type": "string", "minLength": 1 }
    },
    "required": ["decision", "basis"]
  },
  "connections": { "success": "route-limit-decision" }
}
```

Маршрутизация решения: `continue` переходит к следующей фазе, `reset` запускает узел expression сброса счётчика и возвращается обратно.

```json
{
  "type": "condition",
  "id": "route-limit-decision",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "ask-user-limit.decision" },
        "right": "reset"
      },
      "output": "reset"
    }
  ],
  "connections": {
    "reset": "reset-validation-counter",
    "default": "next-phase"
  }
}
```

```json
{
  "type": "expression",
  "id": "reset-validation-counter",
  "expressions": ["validation_round = 0"],
  "connections": { "default": "fix-step" }
}
```

:::caution
Направление ветви лимита прямо к следующей фазе — это антипаттерн молчаливого пропуска. Всегда
направляйте её через узел запроса у пользователя, чтобы пользователь сохранял контроль над
неустранёнными проблемами.
:::

## Структура

```
[action] → [verify] → failure → [diagnose] → unchanged cause → [hold]
                                           → new grounds → [check-retries] → under limit → [retry]
                                                                           → at limit → [escalate-to-user]
```

## Реализация

### Проверка лимита повторов

Переходите к проверке лимита, только если установлено основание для новой попытки.
Лимит здесь служит примером локального правила. Передайте сведения об ошибке и попытке
исправления из `handle-error` на шаг решения.

```json
{
  "type": "condition",
  "id": "check-retry-limit",
  "cases": [
    {
      "when": {
        "operator": "lt",
        "left": { "contextPath": "current_iteration" },
        "right": 3
      },
      "output": "under-limit"
    }
  ],
  "connections": {
    "under-limit": "fix-and-retry",
    "default": "escalate-to-user"
  }
}
```

### Узел эскалации

```json
{
  "type": "agent-directive",
  "id": "escalate-to-user",
  "completionCondition": "Actual user decision and any required repair instructions recorded without waiving mandatory authority or review",
  "directive": "After {{current_iteration}} attempts the issue remains. Problem (data) — {{handle-error.last_error}}. Attempted fix (data) — {{handle-error.attempted_fix}}. Explain impact and recommend a course. Ask once in chat. Offer continue with a limitation or skip only for an optional step. Offer reset only on new grounds and fix only for actionable instructions. Record those grounds or instructions for the next attempt. Abort stops further work. Hold for an unresolved decision.",
  "humanGate": { "label": "Decide how to proceed after a failure" },
  "inputSchema": {
    "type": "object",
    "properties": {
      "user_decision": { "type": "string", "enum": ["continue", "reset", "fix", "skip", "abort"] },
      "user_instructions": { "type": "string" }
    },
    "required": ["user_decision"],
    "if": {
      "properties": { "user_decision": { "enum": ["fix", "reset"] } },
      "required": ["user_decision"]
    },
    "then": {
      "required": ["user_instructions"],
      "properties": { "user_instructions": { "type": "string", "minLength": 1 } }
    }
  },
  "connections": { "success": "route-user-decision" }
}
```

:::tip
Всегда предоставляйте контекст пользователю: что не удалось, сколько попыток было, что пробовали.
Это помогает ему принять обоснованное решение.
:::

### Маршрутизация решения пользователя

Один узел condition обслуживает все решения, допускаемые enum: каждый case называет output для
одного ответа, а оставшийся ответ (`fix`) уходит в `default`. Два ответа могут делить один output,
как здесь `continue` и `skip`.

```json
{
  "type": "condition",
  "id": "route-user-decision",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "reset"
      },
      "output": "reset"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "continue"
      },
      "output": "proceed"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "skip"
      },
      "output": "proceed"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "abort"
      },
      "output": "abort"
    }
  ],
  "connections": {
    "reset": "reset-counter",
    "proceed": "proceed-to-next",
    "abort": "workflow-aborted",
    "default": "apply-user-fix"
  }
}
```

```json
{
  "type": "expression",
  "id": "reset-counter",
  "expressions": ["current_iteration = 0"],
  "connections": { "default": "fix-and-retry" }
}
```

## Сбор контекста ошибок

Сохраняйте ошибки при повторах. При возврате из `reset-counter` поручите исполнителю
`fix-and-retry` до следующей попытки выяснить по `escalate-to-user.user_instructions`,
что изменилось.

```json
{
  "id": "handle-error",
  "type": "agent-directive",
  "completionCondition": "Observed failure and attempted repair recorded for the escalation consumer",
  "connections": { "success": "check-retry-limit" },
  "directive": "Record error details for escalation context.\n\nCurrent iteration: {{current_iteration}}\nError encountered: [describe error]",
  "inputSchema": {
    "properties": {
      "last_error": { "type": "string" },
      "attempted_fix": { "type": "string" }
    },
    "required": ["last_error", "attempted_fix"]
  }
}
```

## Корректное прерывание

```json
{
  "type": "agent-directive",
  "id": "workflow-aborted",
  "completionCondition": "Owned partial results and unresolved work recorded; only authorized cleanup performed",
  "directive": "User chose to abort workflow.\n\nCleanup tasks:\n- Save partial progress\n- Document what was completed\n- Note why abort was necessary",
  "inputSchema": {
    "properties": {
      "cleanup_completed": { "type": "boolean" },
      "progress_summary": { "type": "string" }
    },
    "required": ["cleanup_completed"]
  },
  "connections": { "success": "end-aborted" }
}
```

Завершение авторского маршрута через `end` даёт обычный завершённый запуск с описанным частичным результатом; оно не переводит выполнение в статус `stopped`. Для фактической остановки используйте разрешённое действие `execution` (`stop-execution`) и его требования, не отвечая фиктивным успехом.

## Уровни эскалации

Для сложных workflow рассмотрите несколько уровней эскалации:

1. Установите причину и определите, поможет ли новая попытка.
2. Повторите действие только при новых основаниях и в пределах разрешённого лимита.
3. Уведомите пользователя, если это разрешено. Продолжайте только независимую разрешённую работу.
4. Дождитесь решения, которое пользователь оставил за собой.
5. По указанию пользователя остановитесь и сохраните фактический результат.

## Реальный пример

Пример ответственности за получение настоящего ответа пользователя; его решение должен читать соответствующий маршрут содержащего workflow:

```json
{
  "id": "collect-user-feedback",
  "type": "agent-directive",
  "completionCondition": "Actual user decision and relevant guidance recorded",
  "connections": { "success": "route-feedback" },
  "directive": "Verification failed {{current_iteration}} times. Summarize the cause, impact and attempts. Explain the available options and recommend one. Ask once in chat. Continue only with a new basis for repair, skip only a waivable condition, or modify the plan if a decision must change. Record the user's directions.",
  "humanGate": { "label": "Choose how to resolve the verification failure" },
  "inputSchema": {
    "properties": {
      "user_guidance": { "type": "string", "minLength": 1 },
      "decision": { "type": "string", "enum": ["continue", "skip", "modify"] }
    },
    "required": ["decision", "user_guidance"]
  }
}
```

## Связанные паттерны

- [Цикл валидации](/ru/docs/patterns/validation-loop/) - Автоматический повтор перед эскалацией
- [Верификация шагов](/ru/docs/patterns/step-verification/) - Что запускает эскалацию
