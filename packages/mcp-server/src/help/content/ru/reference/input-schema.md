---
title: Справочник Input Schema
description: Валидация JSON Schema для входных данных workflows
---

## Обзор

Узлы agent-directive проверяют ответы агента по JSON Schema (Draft 7). Проверка останавливается,
как только можно отклонить ответ. Например, если в массиве несколько ошибочных элементов,
сообщение может указать только на первый из них. Перед повторной отправкой сверьте весь ответ со схемой.

## Базовая структура

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "field_name": { "type": "string" }
    },
    "required": ["field_name"]
  }
}
```

## Определения типов

### String

```json
{
  "properties": {
    "name": { "type": "string" },
    "description": { "type": "string", "minLength": 10 },
    "code": { "type": "string", "maxLength": 100 }
  }
}
```

### Number

```json
{
  "properties": {
    "score": { "type": "number", "minimum": 0, "maximum": 100 },
    "count": { "type": "integer", "minimum": 1 }
  }
}
```

### Boolean

```json
{
  "properties": {
    "confirmed": { "type": "boolean" }
  }
}
```

### Array

```json
{
  "properties": {
    "items": {
      "type": "array",
      "items": { "type": "string" },
      "minItems": 1,
      "maxItems": 10
    }
  }
}
```

### Object

```json
{
  "properties": {
    "config": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean" },
        "value": { "type": "number" }
      },
      "required": ["enabled"]
    }
  }
}
```

## Ограничения Enum

### String Enum

```json
{
  "properties": {
    "status": { "type": "string", "enum": ["pending", "approved", "rejected"] },
    "decision": { "type": "string", "enum": ["yes", "no"] }
  }
}
```

### Boolean-подобный Enum

Для ответов на русском:

```json
{
  "properties": {
    "confirmed": { "type": "string", "enum": ["да", "нет"] }
  }
}
```

:::tip
Выбирайте boolean или строковый enum по фактическому контракту ответа. Строки `"да"` и `"нет"` обе истинны в условных шаблонах: сравнивайте значение enum явно, а не используйте его как boolean.
:::

## Optional и Required

### Обязательные поля

```json
{
  "required": ["result", "confidence"]
}
```

### Необязательные поля со значением по умолчанию

```json
{
  "properties": {
    "verbose": { "type": "boolean", "default": false }
  }
}
```

`default` выше — аннотация схемы: валидация ответа не заполняет отсутствующее значение. Defaults реестра имеют отдельный контракт инициализации.

### Паттерн необязательного пропуска

```json
{
  "properties": {
    "result": { "type": "string" },
    "skip": { "type": "string", "enum": ["yes"] }
  },
  "oneOf": [{ "required": ["result"] }, { "required": ["skip"] }]
}
```

Агент предоставляет либо `result`, либо `skip`, но не оба.

## Валидация по паттерну

### Паттерн пути к файлу

```json
{
  "properties": {
    "file_path": {
      "type": "string",
      "pattern": "^[a-zA-Z0-9/_.-]+\\.(json|yaml|md)$"
    }
  }
}
```

Приведённый regex пути — пример ограничения формата, а не полномочий на файловую систему или защиты от traversal; он также исключает пробелы и Unicode. За безопасность пути отвечает фактическая граница storage/materialize.

### Паттерн email

```json
{
  "properties": {
    "email": {
      "type": "string",
      "pattern": "^[^@]+@[^@]+\\.[^@]+$"
    }
  }
}
```

### Паттерн URL

```json
{
  "properties": {
    "url": {
      "type": "string",
      "pattern": "^https?://"
    }
  }
}
```

## Валидация массивов

### Типизированные элементы массива

```json
{
  "properties": {
    "tags": {
      "type": "array",
      "items": { "type": "string" }
    }
  }
}
```

### Объектные элементы массива

```json
{
  "properties": {
    "steps": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string" },
          "status": { "type": "string", "enum": ["done", "pending"] }
        },
        "required": ["name", "status"]
      },
      "minItems": 1
    }
  }
}
```

## Дополнительные свойства

### Строгая схема (по умолчанию)

```json
{
  "type": "object",
  "properties": {
    "result": { "type": "string" }
  },
  "required": ["result"],
  "additionalProperties": false
}
```

Отклоняет любые поля, не определённые в properties. Движок автоматически применяет `additionalProperties: false` ко всем объектным схемам с `properties`, поэтому это поведение по умолчанию даже без явного указания.

### Разрешить дополнительные поля

```json
{
  "additionalProperties": true
}
```

Явно укажите `additionalProperties: true`, чтобы входная валидация допускала дополнительные поля.
Но каждый ключ объектного ответа ноде agent-directive должен быть объявлен как выходное поле
верхнего уровня в `properties` или `globalInputs`; иначе движок отклонит его до перехода к следующему шагу.

## Описания для агентов

Добавляйте описания, чтобы помочь агентам понять назначение полей:

```json
{
  "properties": {
    "issues_count": {
      "type": "number",
      "minimum": 0,
      "description": "Number of reproducible blocking findings in the report; zero is valid"
    },
    "evidence": {
      "type": "string",
      "description": "Concrete proof that work is complete (test output, command results)"
    }
  }
}
```

> **note:** Описания показываются агентам в ошибках валидации и подсказках.

## Магические переменные

Специальная переменная `execution_note` обновляет произвольную заметку execution, независимо от
[названия задачи](/ru/docs/concepts/workflows/#название-задачи-запуска):

```json
{
  "properties": {
    "execution_note": {
      "type": "string",
      "description": "Note to identify this execution"
    }
  }
}
```

Подробнее в [Магические переменные](/ru/docs/reference/magic-variables/).

## Типичные паттерны

### Ответ Да/Нет

```json
{
  "type": "object",
  "properties": {
    "result": { "type": "string", "enum": ["yes", "no"] },
    "reason": { "type": "string" }
  },
  "required": ["result"]
}
```

### Число с доказательством

```json
{
  "type": "object",
  "properties": {
    "error_count": { "type": "number", "minimum": 0 },
    "evidence": { "type": "string", "minLength": 10 }
  },
  "required": ["error_count", "evidence"]
}
```

### Множественный выбор

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": ["create", "edit", "delete", "skip"]
    },
    "details": { "type": "string" }
  },
  "required": ["action"]
}
```

## Смотрите также

- [Магические переменные](/ru/docs/reference/magic-variables/) - Специальные поля ввода
- [Валидация](/ru/docs/reference/validation/) - Как работает валидация
