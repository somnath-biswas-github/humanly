# Edge case fixture

Quoted and listed examples are still examples:

> ```json
> {"quoted": true}
> ```

- step

  ```json
  {"listed": true}
  ```

- outer
  - inner

    ```json
    {"nested": true}
    ```

> <!-- check-links: json-fragment -->
> ```json
> "quotedFragment": true
> ```

jsonc is left alone, comments and trailing commas included:

```jsonc
// not parsed
{"jsonc": true,}
```

A JSON fence shown inside a Markdown example is not itself an example:

````md
```json
{"exampleOnly": ,}
```
````

```json
{"unicode": "xin chào 🎉"}
```
