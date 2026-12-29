# Using attachments and image descriptions

**Memento does not include a feature that analyzes what is in a photo or an audio file. You choose a program or model and connect it.** Memento hands the file to that program, saves the text it gets back in the memory, and lets you search by that text. There is no way to connect video analysis yet.

Attachments are off by default. Saving, finding, and injecting text works the same without them, and you do not need any special hardware.

## What each type needs

| Type | What you set up | If you do not |
|---|---|---|
| Text | Nothing | Does not apply. Saving and searching work right after installation |
| Text in images, text in PDFs | Attachments turned on and the conversion packages (about 178MB). The text is read on your computer | You cannot attach the file. You can still save the text by typing it in |
| What a photo shows | The above, plus an AI tool or model to write a description (three ways below) | Only text in the photo is read. A photo with no text and no description is rejected and no memory is created |
| Audio | Attachments turned on and a transcription program ([example and setup, Korean](../../examples/stt/README.md)) | The audio file is rejected and no memory is created |
| Video | Not supported yet | The video file is rejected, even with a transcription program connected |

- Images can be PNG, JPEG, or WebP. HEIC, the default photo format on iPhones, is not accepted, so convert it to JPEG.
- Text in an image is kept when it reads clearly. An image with only a very short sign such as "3F", or only a blurry sign within a photo, may be rejected like an image with no text, so add a `description`.
- A blurry or noisy picture of a document may be rejected as a whole, even with many lines of text, or saved with some correctly read lines missing. In 60 degraded test documents (30 blurred, 10 noisy, 10 low resolution, 10 imitating phone photos), 252 words of 4 or more characters were read correctly before noise lines were filtered, and 230 after. Filtering left 7 of the images with no text at all. Of those 7, only 1 blurred receipt had any correctly read word of 4 or more characters before filtering (3 words).
- Very short signs in generated test images are also read correctly less often after filtering: 30 before and 23 after in a set of 188 images, 5 before and 1 after in a set of 16 single-word images.
- When lines of an image are dropped and the memory is saved, the save response reports the count in `image_dropped_lines`. If you added no `description`, it also carries a notice in `image_dropped_notice` (in Korean). Images whose description is left to the server get no notice. The count includes noise misread from patterns. Check the original image, and write anything that must not be lost in `content` or `description` yourself. A description cannot be added to a saved memory, so attaching the same image again with `description` creates one more memory.
- Audio can be WAV, FLAC, OGG, MP3, or M4A.
- PDFs whose pages are images, such as scans, need page text reading turned on separately. Set `MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES` to the maximum number of pages to read, from 1 to 12.
- A server running directly on Windows does not accept attachments yet. Tools connected with a token bound to an agent or project cannot attach files either.

## Example: one cat photo

Say you want to find `cat.jpg`, a photo with no text in it, by searching for "cat sleeping by the window". The result depends on your setup.

| Setup | When you attach the photo | When you search "cat sleeping by the window" |
|---|---|---|
| Nothing turned on | You get an error that attachments are off, and no memory is created | Not found. If your AI tool saved what it saw as plain text in `content`, that text is found |
| Attachments only | Rejected because there is no text to read, and no memory is created. Most text misread from patterns is discarded | Not found |
| Attachments on, AI tool writes a description | The description and file location are saved right away | Found |
| Attachments on, description command connected | The memory is created right away with a "description pending" line in Korean (「그림 설명: 쓰는 중」). The description is filled in when the model finishes | Found once the description is filled in |

By default, Memento does not keep the photo file. It stays in the inbox folder, and if you move or delete the file, the location in the memory no longer matches.

To keep the file together with the memory, turn on stored copies with `MEMENTO_ATTACHMENT_STORE_MAX_BYTES`. Files attached after that get a copy. Even if you move or delete the file in the inbox folder, you can log in to the dashboard, open the memory in memory search (「기억 찾기」), and download the copy (「복사본 내려받기」). A stdio server running directly on your computer returns the path of the copy in `recall` results. A copy is deleted together with its memory, so do not use it as a backup. The values are in the attachment section of [commands.md](../../agents/commands.md) (Korean).

If the inbox folder is slow or stops responding, such as a network drive, Memento waits at most 0.5 seconds per location lookup and returns the memory without the attachment field (file location and status). One response can look up locations two or three times, so a slow folder that has not stopped adds that much. The location comes back once the folder responds again. If it does not come back after you reconnect the folder, restart the server.

If the inbox folder stops responding for 10 seconds while a `remember` call is opening or reading an attached file, the call ends with an `attachment_inbox_not_responding` error and no memory is saved. Send it again a little later. A file that is slow but still being read does not hit this 10-second limit, only the 300-second limit for the whole call. If the same error continues after you reconnect the folder, restart the server.

While the inbox folder is not responding, the server behaves as follows.

- **Startup**: if the folder does not answer for 10 seconds, the server prints one `[CONFIG WARN]` line and starts. Saving and searching text works as usual. Attachments are accepted only after the folder comes back and its location is confirmed to be safe. If the location is confirmed to be unsafe, the server refuses to start, as before. It also refuses to start, as before, when the folder returns a read error instead of hanging.
  - **Inbox folder set through a link**: suppose the path in `MEMENTO_ATTACHMENT_INBOX_DIR` is a link inside the store folder, the dashboard static path, or the `backups`, `logs`, `quarantine` or `tmp` folder next to the database, and the real folder is somewhere else. The server normally starts with this setup, but it refuses to start while the folder is not responding. It cannot follow the link, so it judges by the written path alone and treats the folders as overlapping. Restore the folder connection, or set the path of the real folder instead of the link, then start the server again.
- **Deleting stored copies**: if the server cannot confirm that the inbox folder and the store folder do not overlap, it deletes nothing and checks again 10 minutes later. The same applies when either folder returns an error because of missing read permission or a lost connection. `wipe_memory` reports that the memory was deleted and gives the number of copies still left in `attachment_copies_left`.
- **Shutdown**: closing the database and releasing the port do not wait for the folder. However, the operating system can hold a process that is stuck on a stalled folder, so the process may stay in the process list until the folder comes back, even if you kill it. Restarting the container may not finish during that time either. Restore or unmount the stalled mount first, then restart the container.

## Three ways to get a photo description

| | 1. Your AI tool writes it | 2. A model on your computer | 3. An external service |
|---|---|---|---|
| What you need | An AI tool (MCP client) that can see images | A vision model, an OpenAI-compatible server (Ollama, llama.cpp, and so on), and more memory than the model file size | An OpenAI-compatible API that accepts images, and a key |
| Where the photo goes | The AI tool's model provider | Stays on your computer | That service |
| Where the description is written | The AI tool's model provider | On your computer | That service |
| Cost | Part of your AI tool usage | No API fee | That service's price for each photo |
| Extra setup | None | Description command | Description command and a key file |

Start with option 1. You do not have to run a model, and if your AI tool has already seen the image, the photo goes nowhere new. Choose option 2 if you add many photos without an AI tool, or if you do not want photos to leave your computer.

With every option, the saved description is in your own database. When an AI tool later finds that memory with `recall`, the description text goes to that tool's model provider. This is also true for option 2. Memories that are added to a conversation without a search (`memory_injection`, hooks, session start) carry only a photo marker, the text you wrote alongside it, and the file location, not the description. If you edited the memory with `memory_id`, your own text is left out too; `recall` still returns it.

## First: turn attachments on

All three options need this. If you only use audio, you do not need the conversion packages in step 1.

1. Install the conversion packages (about 178MB). The command is in the attachment section of [commands.md](../../agents/commands.md) (Korean).
2. Create the inbox folder, `~/.memento/inbox`. Only files in this folder can be attached.
3. Set `MEMENTO_ATTACHMENTS_ENABLED=true` in the server environment and restart.

With docker you also have to rebuild the image and raise the memory limit. See the same document.

## Option 1: your AI tool writes the description

Put the photo in the inbox folder and ask your AI tool to look at it and remember it with a description. The tool calls `remember` like this:

```json
{
  "type": "episodic",
  "content": "Photo of our cat",
  "attachments": [{ "path": "cat.jpg", "description": "A striped cat curled up asleep on a cushion by a sunny window" }]
}
```

The description command from options 2 and 3 is not called for an image that already has a description.

## Option 2: a model on your computer

Run a vision model and point `scripts/describe-image-client.mjs`, included in the Memento package, at its address. With Ollama it looks like this. **In our test this small model named the right subject in all 20 photos in English, but only 15 texts were clean, below our passing line of 18. We do not recommend it for Korean.** See [the results](#what-we-have-and-have-not-tested) below.

```bash
ollama pull qwen3-vl:4b    # 3.3GB download
node /absolute/path/scripts/describe-image-client.mjs http://localhost:11434/v1/chat/completions qwen3-vl:4b --lang en ~/Pictures/test.jpg; echo "exit code $?"
```

If you get a description and exit code 0, add the command to the server environment and restart. The first item is the absolute path of `node` (`which node`).

```bash
MEMENTO_IMAGE_DESCRIBE_COMMAND=["/usr/bin/node", "/absolute/path/scripts/describe-image-client.mjs", "http://localhost:11434/v1/chat/completions", "qwen3-vl:4b", "--lang", "en"]
```

- Descriptions are in Korean unless you pass `--lang en`.
- A model needs much more memory than its file size. `qwen3-vl:4b` is a 3.3GB download but used up to 12.0GB in our test.
- The script needs only Node.js. If you run Memento through `npx`, the package location can change, so copy this one file to a fixed folder.
- If the model finishes its answer normally but the description stops in the middle of a sentence, it is saved only up to its last complete sentence. It is thrown away if too little is left. An answer that hit the output token limit is thrown away as a whole.
- Exit code 65 means the model's text was not clean and was thrown away. If it keeps happening, try another model. If standard error says 「길이 제한」 (length limit), the answer did not finish within the 700 output tokens. A model's reasoning text can use them all. Add `--extra-body '{"max_tokens":2000}'` to the command to raise the limit. In the `MEMENTO_IMAGE_DESCRIBE_COMMAND` array, write it as two items: `"--extra-body", "{\"max_tokens\":2000}"`. Settings that turn thinking off had no effect on `qwen3-vl:4b`.
- Inside a docker container, `localhost` is the container itself. Use an address the container can reach.
- If the model server is off, the memory is still created right away, and the description is filled in once the server is back (for up to 14 days).

## Option 3: an external service

Use the service's address and model name, and pass the API key as a one-line file. Do not write the key in the command. **We have not tested any external service yet either.**

```bash
MEMENTO_IMAGE_DESCRIBE_COMMAND=["/usr/bin/node", "/absolute/path/scripts/describe-image-client.mjs", "https://api.example.com/v1/chat/completions", "vision-model", "--lang", "en", "--key-file", "/absolute/path/key.txt"]
```

- Every image attached without a description goes to that service. It is a copy with the long side reduced to 1,280px and metadata such as the photo's location removed.
- The script sends `max_tokens` and `temperature`. A model that rejects them cannot be used. Run the command by hand on one photo first.
- To estimate the cost per photo, add the service's image input price and up to 700 output tokens. If the text is not clean, the command runs up to 3 times.

Arguments, states, and retry rules are in the [description command example](../../examples/describe/README.md) (Korean).

## Whether saved text is sent to other models

Depending on your settings, Memento uses models for relation extraction, grouping and summarizing memories, judging replaced values, procedure extraction, the search gate, and the personal knowledge agent's answers. Text from attachments is often private, so **by default, memories with attachments are not sent to these models.**

`MEMENTO_ATTACHMENT_TEXT_EGRESS` controls this.

| Value | Meaning |
|---|---|
| `false` (default) | Memories with attachments are not sent to the models above. Search still finds them, but they are left out of model-based relation linking, grouping, replacement judging, and the personal knowledge agent's answers |
| `true` | They are sent like any other memory, except that the personal knowledge agent still does not get text read from the attachment |

- **They are not sent to a model on your own computer (`LLM_PROVIDER=ollama`) either.** The setting does not distinguish where a model runs.
- **With `true`, text can leave your computer even if you chose a local model.** If Ollama cannot be reached, relation extraction and procedure extraction fall back to OpenAI or Gemini when a key for them is set. To keep the text on your computer, leave this at `false`, or turn it on only in an installation with no external provider keys at all. Turn it off before you add an external provider later.
- **A search query that contains attachment block lines is not sent to the search gate.** The recognized lines are the first line of a block such as `[첨부 1: 그림, 원본은 받는 폴더에]`, a line starting with `그림 설명(모델이 씀,`, and the `원본 sha256:` line. Only memories among the top 10 whose local search scores pass the bar are then returned, so you get at most 10 even with a larger `limit`, and sometimes none. Text copied without any of these three lines is not recognized and does go to the gate.
- Three paths are not blocked by this setting: remote embeddings (`EMBEDDING_PROVIDER` set to `openai` or `gemini`), AI tools that look up and read the memory, and the question you type to the personal knowledge agent. Remote embeddings also receive search queries. They are not used by default.
- The personal knowledge agent does not use memories with attachments in its answers, even when it runs on a local model. The text you wrote alongside the attachment is left out too, and the next best memory without an attachment takes the place. With `true`, the attachment marker (such as “[사진 있음…]”, photo attached) and the text you wrote alongside it are used (only the marker for an edited attachment memory), but text read from the attachment is still not sent.
- A memory that restates attachment text in other words is not recognized. If an AI tool saves a photo description that way in another memory, that memory is sent like any other. Some summaries of agent session records are not recognized either.
- The setting is about text. Photos are only handed to the command you set in option 2 or 3.

## What we have and have not tested

| Combination | Status |
|---|---|
| A 30B-class vision model on a llama.cpp server, with the example command writing Korean | Tested. On 20 public photos without people, 19 had the right subject and all 20 were found in the top 10 by a worded search |
| Ollama with `qwen3-vl:4b`, Korean | Tested. On the same 20 photos, 12 got a description, 8 had the right subject, and 10 had clean text. With `max_tokens` raised to 2000: 16, 14, and 13 |
| Ollama with `qwen3-vl:4b`, English (`--lang en`) | Tested. All 20 got a description with the right subject. 15 had clean text; most of the others were cut off at the end. Changed after the test: an answer that ends normally is now saved up to its last complete sentence |
| Other models and OpenAI-compatible servers | Not tested |
| External services | Not tested |

Our passing line is 16 of 20 for the subject and 18 of 20 for clean text. `qwen3-vl:4b` passed only the subject line in English, and neither line in Korean. The judging was done by AI models comparing the photo and the text, not by people. The Ollama test was run on 2026-12-23 with Ollama 0.40.25, with the script and the model on different machines. The `max_tokens` 2000 result was judged by one model, the others by two models separately.

Models sometimes make up place and product names. Write exact names yourself in `content` or `description`.
