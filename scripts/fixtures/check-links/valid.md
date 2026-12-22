# Valid JSON fixture

```json
{"status": "ok", "count": 2}
```

Other fenced languages are left alone, even when malformed:

```js
const broken = {;
```
