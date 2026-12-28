# App replay

Build: `node rust/replay/run.js C:/gtmp/st/torrstream-rel.exe '{port}'`

Passed: 308/313

Fallback rate: not reported by this build

## Distinct differences

| Cases | Id | Where | Kind |
| ---: | --- | --- | --- |
| 2 | `1b99cc20` | `body $.error` | value, error message; status 400 matches |
| 2 | `ec2ca475` | `header content-security-policy` | missing key |
| 2 | `0da8054c` | `header content-type` | text |
| 2 | `8502dd10` | `header etag` | extra key |
| 2 | `6b521040` | `body` | text |
| 1 | `aac933f8` | `header vary` | text |

## Failing cases

### 022-bad-json

Arguments: `POST /api/history/add`

The status (400) and headers match; only the body differs.

at body $.error, char 0: expected "⟨U⟩nexpected end of…", got "⟨Н⟩екорректный JSON…"

body:

```diff
- {"success":false,"error":"Unexpected end of JSON input"}
+ {"success":false,"error":"Некорректный JSON в теле запроса"}
```

### 023-bad-json-null

Arguments: `POST /api/history/add`

The status (400) and headers match; only the body differs.

at body $.error, char 0: expected "⟨U⟩nexpected token …", got "⟨Н⟩екорректный JSON…"

body:

```diff
- {"success":false,"error":"Unexpected token 'n', \"null\" is not valid JSON"}
+ {"success":false,"error":"Некорректный JSON в теле запроса"}
```

### 169-diag-word

Arguments: `GET /api/admin/diagnostics/abc`

at header content-security-policy (missing key)

header content-security-policy:

```diff
- default-src 'none'
(missing)
```

at header content-type, line 1, column 1, char 0: expected "⟨t⟩ext/html; charse…", got "⟨a⟩pplication/json;…"

header content-type:

```diff
- text/html; charset=utf-8
+ application/json; charset=utf-8
```

at header etag (extra key)

header etag:

```diff
the original did not send it, the build sent `W/"3c-6kqZlFm8qUyb/rzqOCOWJH4eTWQ"`
```

at body, line 1, column 1, char 0: expected "⟨<⟩!DOCTYPE html>", got "⟨{⟩\"success\":false,…"

body:

```diff
- <!DOCTYPE html>
- <html lang="en">
- <head>
- <meta charset="utf-8">
- <title>Error</title>
- </head>
- <body>
- <pre>Cannot GET /api/admin/diagnostics/abc</pre>
- </body>
- </html>
+ {"success":false,"error":"Нет такого отчёта"}
(trailing newline: expected true, got false)
```

### 191-studio-304

Arguments: `GET /api/studios/netflix`

at header vary, line 1, column 7, char 6: expected "Origin⟨⟩", got "Origin⟨,⟩ Accept-Encoding"

header vary:

```diff
- Origin
+ Origin, Accept-Encoding
```

### 257-probe-throw

Arguments: `GET /api/probe/throw`

at header content-security-policy (missing key)

header content-security-policy:

```diff
- default-src 'none'
(missing)
```

at header content-type, line 1, column 1, char 0: expected "⟨t⟩ext/html; charse…", got "⟨a⟩pplication/json;…"

header content-type:

```diff
- text/html; charset=utf-8
+ application/json; charset=utf-8
```

at header etag (extra key)

header etag:

```diff
the original did not send it, the build sent `W/"4c-QsrUbNPBW/FX8o6/BVIx0OXl0yo"`
```

at body, line 1, column 1, char 0: expected "⟨<⟩!DOCTYPE html>", got "⟨{⟩\"success\":false,…"

body:

```diff
- <!DOCTYPE html>
- <html lang="en">
- <head>
- <meta charset="utf-8">
- <title>Error</title>
- </head>
- <body>
- <pre>Internal Server Error</pre>
- </body>
- </html>
+ {"success":false,"error":"Внутренняя ошибка сервера"}
(trailing newline: expected true, got false)
```
