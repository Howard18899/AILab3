import fs from 'node:fs'

const defaultCandidates = [
  '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-search-deepseek/lib/index.js',
  '/opt/dsh-tui/lib/node_modules/@deepseek-harness-tui/dsh-tui/node_modules/@deepseek-ai/dsh-web-search-deepseek/lib/index.js'
]
const candidates = process.env.DSH_SEARCH_PATCH_CANDIDATES
  ? process.env.DSH_SEARCH_PATCH_CANDIDATES.split(':').filter(Boolean)
  : defaultCandidates

const responseMapper = `function mapResponsesResponse(response, streamedText = "", streamedAnnotations = []) {
\tconst seen = /* @__PURE__ */ new Set();
\tconst sources = [];
\tconst addSource = (annotation, text) => {
\t\tif (annotation.type !== "url_citation" || annotation.url == null || annotation.url.length === 0 || seen.has(annotation.url)) return;
\t\tseen.add(annotation.url);
\t\tconst start = Number.isInteger(annotation.start_index) ? annotation.start_index : -1;
\t\tconst end = Number.isInteger(annotation.end_index) ? annotation.end_index : -1;
\t\tconst snippet = start >= 0 && end > start ? text?.slice(start, end) : void 0;
\t\tsources.push({
\t\t\turl: annotation.url,
\t\t\t...annotation.title != null && annotation.title.length > 0 ? { title: annotation.title } : {},
\t\t\t...snippet != null && snippet.length > 0 ? { snippet } : {}
\t\t});
\t};
\tfor (const output of response.output ?? []) for (const part of output.content ?? []) {
\t\tif (part.type !== "output_text") continue;
\t\tfor (const annotation of part.annotations ?? []) addSource(annotation, part.text);
\t}
\tfor (const annotation of streamedAnnotations) addSource(annotation, streamedText);
\tif (sources.length === 0) throw new WebError("Relay Responses search returned no URL citations", "WEB_PROVIDER_ERROR");
\treturn { sources, truncated: false };
}
async function mapResponsesStream(response) {
\tconst payload = await response.text();
\tlet completed;
\tlet streamedText = "";
\tconst streamedAnnotations = [];
\tfor (const line of payload.split(/\\r?\\n/)) {
\t\tif (!line.startsWith("data: ") || line === "data: [DONE]") continue;
\t\tlet event;
\t\ttry {
\t\t\tevent = JSON.parse(line.slice(6));
\t\t} catch {
\t\t\tcontinue;
\t\t}
\t\tif (event.type === "error") throw new WebError(event.message ?? event.error?.message ?? "Relay Responses search failed", "WEB_PROVIDER_ERROR");
\t\tif (event.type === "response.output_text.delta" && typeof event.delta === "string") streamedText += event.delta;
\t\tif (event.type === "response.output_text.annotation.added" && event.annotation != null) streamedAnnotations.push(event.annotation);
\t\tif (event.type === "response.completed") completed = event.response;
\t}
\tif (completed == null) throw new WebError("Relay Responses search stream ended without response.completed", "WEB_PROVIDER_ERROR");
\treturn mapResponsesResponse(completed, streamedText, streamedAnnotations);
}
`

const oldEndpoint = '\t\tconst endpoint = `${options.baseURL}/messages`;'
const newEndpoint = '\t\tconst endpoint = `${options.baseURL}/responses`;'
const oldBody = `\t\tconst body = {
\t\t\tmodel: options.model,
\t\t\tmax_tokens: options.maxTokens,
\t\t\tmessages: [{
\t\t\t\trole: "user",
\t\t\t\tcontent: [{
\t\t\t\t\ttype: "text",
\t\t\t\t\ttext: \`Perform a web search for the query: \${request.query}\`
\t\t\t\t}]
\t\t\t}],
\t\t\ttools: [{
\t\t\t\ttype: "web_search_20250305",
\t\t\t\tname: "web_search",
\t\t\t\tmax_uses: options.maxUses
\t\t\t}]
\t\t};`
const newBody = `\t\tconst body = {
\t\t\tmodel: options.model,
\t\t\tmax_output_tokens: options.maxTokens,
\t\t\tinput: [{
\t\t\t\trole: "user",
\t\t\t\tcontent: [{
\t\t\t\t\ttype: "input_text",
\t\t\t\t\ttext: \`Perform a web search for the query: \${request.query}\`
\t\t\t\t}]
\t\t\t}],
\t\t\ttools: [{ type: "web_search" }],
\t\t\ttool_choice: "auto",
\t\t\tstore: false,
\t\t\tstream: true
\t\t};`
// The surrounding doc comment changed between DSH releases. The class
// declaration is the stable, unique boundary after the response mappers.
const mapperMarker = 'var DeepSeekSearchProvider = class {'
const oldReturn = '\t\t\treturn mapAnthropicResponse(await response.json());'
const newReturn = '\t\t\treturn await mapResponsesStream(response);'
const strictCompletion = '\tif (completed == null) throw new WebError("Relay Responses search stream ended without response.completed", "WEB_PROVIDER_ERROR");'
const tolerantCompletion = `\tif (completed == null) {
\t\tif (streamedAnnotations.length === 0) throw new WebError("Relay Responses search stream ended without response.completed or URL citations", "WEB_PROVIDER_ERROR");
\t\tcompleted = { output: [] };
\t}`

function replaceOnce(source, oldValue, newValue, label, path) {
  const first = source.indexOf(oldValue)
  if (first < 0 || source.indexOf(oldValue, first + oldValue.length) >= 0) {
    throw new Error(`${path}: expected exactly one ${label} marker`)
  }
  return source.replace(oldValue, newValue)
}

let patched = 0
for (const path of candidates) {
  if (!fs.existsSync(path)) continue
  let source = fs.readFileSync(path, 'utf8')
  if (source.includes(oldEndpoint)) {
    source = replaceOnce(source, oldEndpoint, newEndpoint, 'endpoint', path)
    source = replaceOnce(source, oldBody, newBody, 'request body', path)
    source = replaceOnce(source, mapperMarker, `${responseMapper}${mapperMarker}`, 'mapper insertion', path)
    source = replaceOnce(source, oldReturn, newReturn, 'response parser', path)
  } else if (!source.includes(newEndpoint) || !source.includes('async function mapResponsesStream(response)')) {
    throw new Error(`${path}: unsupported search provider layout; refusing to build an unpatched image`)
  }
  if (source.includes(strictCompletion)) {
    source = replaceOnce(source, strictCompletion, tolerantCompletion, 'EOF fallback', path)
  } else if (!source.includes('streamedAnnotations.length === 0')) {
    throw new Error(`${path}: expected strict completion check or existing EOF fallback`)
  }
  fs.writeFileSync(path, source)
  patched += 1
}

if (patched === 0) throw new Error('DeepSeek Harness search provider was not found')
console.log(`Patched ${patched} DeepSeek Harness search provider installation(s)`)
