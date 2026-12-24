---
"@neontechspace/fluxerly": minor
---

### Split long messages without breaking code blocks

`text.split` accepts `keepCodeBlocks: true`. A piece that ends inside a code block closes it, and the next piece opens it again with the same fence and language, so long answers from an AI model, logs and other Markdown stay readable over several messages:

```ts
text.split(answer, { maxLength: MessageLimits.content, keepCodeBlocks: true })
```

A block that fits into one piece stays whole, and a longer one is cut between its lines. Cuts also avoid inline code, links, mentions, custom emoji and timestamps where possible. Blocks in quotes, lists and spoilers work too. Without the option nothing changes, and the pieces still join back to the exact input

`renderCard` and the generated command help now do the same when they split text that contains a code block. Previously the cut parts showed as plain text, and mentions inside them worked again. Cards and help without a code block are split as before
