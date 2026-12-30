import { describe, expect, it } from 'vitest';
import { redactAgentEvent } from './redaction.js';
import { eventFixture } from './test-fixtures.js';
import { redactStructured, redactText } from './text-redaction.js';

// 아래 값은 모두 지어낸 것이다. 저장소의 비밀 값 검사에 걸리지 않게 이어 붙여 만든다.
const PW = ['made', 'up', 'Pw9'].join('');
const LONG = `madeUp${'x7'.repeat(12)}`;
const ghToken = `ghp_${'a1B2'.repeat(9)}`;

/** 빈칸을 넣어 쓴 번호가 다른 값과 이웃한 글 */
const SPACED_NUMBERS: Array<[text: string, expected: string]> = [
  ['901231 - 1234567', '[REDACTED:CREDENTIAL]'],
  ['+82 10 1234 5678 로', '[REDACTED:PHONE] 로'],
  ['전화는 +82 1012345678.', '전화는 [REDACTED:PHONE].'],
  ['+1 (555) 123 4567 로', '[REDACTED:PHONE] 로'],
  ['zk3made@example.test(555) 123-4567', '[REDACTED:EMAIL][REDACTED:PHONE]'],
  ['555 123 4567.901231 - 1234567', '[REDACTED:PHONE].[REDACTED:CREDENTIAL]'],
  ['901231 - 1234567.010 1234 5678', '[REDACTED:CREDENTIAL].[REDACTED:PHONE]'],
  ['901231-1234567.010 1234 5678', '[REDACTED:CREDENTIAL].[REDACTED:PHONE]'],
  [`curl -u "admin 555 123 4567:${PW}" x`, 'curl -u "admin [REDACTED:PHONE]:[REDACTED:PASSWORD]" x'],
  [`curl -u "010 1234 5678:${PW}" x`, 'curl -u "[REDACTED:PHONE]:[REDACTED:PASSWORD]" x'],
  [`curl -u admin:555 123 4567.${PW} x`, 'curl -u admin:[REDACTED:PASSWORD] x'],
  [`the password is ${PW}-555 123 4567 ok`, 'the password is [REDACTED:PASSWORD] ok'],
  [`비밀번호는 ${PW}.555 123 4567 이다`, '비밀번호는 [REDACTED:PASSWORD] 이다'],
  [`비밀번호는 555 123 4567.${PW} 이다`, '비밀번호는 [REDACTED:PASSWORD] 이다'],
  [`mysql --password 555 123 4567.${PW} x`, 'mysql --password [REDACTED:PASSWORD] x'],
  [`Bearer 555 123 4567.${PW} x`, 'Bearer [REDACTED:TOKEN] x'],
  [`msg="pw: "555 123 4567.${PW}" x`, 'msg="pw: "[REDACTED:PASSWORD]" x'],
  ['password=901231 - 1234567 x', 'password=[REDACTED:PASSWORD] x'],
  ['password=+82 1012345678 x', 'password=[REDACTED:PASSWORD] x'],
  ['password=zk3made@example.test(555) 123-4567 x', 'password=[REDACTED:PASSWORD] x'],
  ['password=901231 - 1234567.010 1234 5678 x', 'password=[REDACTED:PASSWORD] x'],
  ['xoxb-Zk3made-555 123 4567 x', '[REDACTED:TOKEN][REDACTED:PHONE] x'],
  ['555 123 4567.@example.test', '[REDACTED:PHONE][REDACTED:EMAIL]'],
];

const MASKED: Array<[text: string, expected: string]> = [
  [`{"password": "${PW}"}`, '{"password": "[REDACTED:PASSWORD]"}'],
  [`{"user":"a","api_key":"${PW}","port":1}`, '{"user":"a","api_key":"[REDACTED:API_KEY]","port":1}'],
  [`{\\"refresh_token\\": \\"${PW}\\"}`, '{\\"refresh_token\\": \\"[REDACTED:TOKEN]\\"}'],
  ['{"password": 12345678}', '{"password": [REDACTED:PASSWORD]}'],
  [`{"password": "${PW} \\"${PW}\\" ${PW}"}`, '{"password": "[REDACTED:PASSWORD]"}'],
  [`{'clientSecret': '${PW}'}`, "{'clientSecret': '[REDACTED:CREDENTIAL]'}"],
  [`DB_PASSWORD=\${DB_PASSWORD:-${PW}}`, 'DB_PASSWORD=[REDACTED:PASSWORD]'],
  [`"Authorization": "Bearer ${PW}"`, '"Authorization": "Bearer [REDACTED:TOKEN]"'],
  [`DB_PASSWORD=${PW}`, 'DB_PASSWORD=[REDACTED:PASSWORD]'],
  [`export GITHUB_TOKEN=${PW}`, 'export GITHUB_TOKEN=[REDACTED:TOKEN]'],
  [`STRIPE_API_KEY="${PW}"`, 'STRIPE_API_KEY="[REDACTED:API_KEY]"'],
  [`REDIS_PASS=${PW} npm start`, 'REDIS_PASS=[REDACTED:PASSWORD] npm start'],
  [`AWS_SECRET_ACCESS_KEY=${PW}`, 'AWS_SECRET_ACCESS_KEY=[REDACTED:CREDENTIAL]'],
  [`dbPassword: '${PW}'`, "dbPassword: '[REDACTED:PASSWORD]'"],
  [`password := "${PW}"`, 'password := "[REDACTED:PASSWORD]"'],
  [`password="${PW} 닫히지 않은 따옴표`, 'password="[REDACTED:PASSWORD]'],
  [`Authorization: Basic ${PW}`, 'Authorization: Basic [REDACTED:TOKEN]'],
  [`curl -H "Authorization: Bearer ${PW}" https://example.test`, 'curl -H "Authorization: Bearer [REDACTED:TOKEN]" https://example.test'],
  [`Bearer ${LONG}`, 'Bearer [REDACTED:TOKEN]'],
  [`token github_pat_${'11AA0_'.repeat(8)}`, 'token [REDACTED:TOKEN]'],
  [`glpat-${LONG}`, '[REDACTED:TOKEN]'],
  ['연락처 010-1234-5678로 주세요', '연락처 [REDACTED:PHONE]로 주세요'],
  ['010 1234 5678', '[REDACTED:PHONE]'],
  ['tel.010.1234.5678', 'tel.[REDACTED:PHONE]'],
  ['01012345678', '[REDACTED:PHONE]'],
  ['+82 10-1234-5678', '[REDACTED:PHONE]'],
  ['901231-1234567', '[REDACTED:CREDENTIAL]'],
  ['주민등록번호는 9012311234567 이다', '주민등록번호는 [REDACTED:CREDENTIAL] 이다'],
  [`비밀번호는 ${PW} 입니다`, '비밀번호는 [REDACTED:PASSWORD] 입니다'],
  [`비번은 ${PW}이에요`, '비번은 [REDACTED:PASSWORD]이에요'],
  [`비밀번호: ${PW}`, '비밀번호: [REDACTED:PASSWORD]'],
  [`비밀번호 ${PW}`, '비밀번호 [REDACTED:PASSWORD]'],
  [`비밀번호를 ${PW}로 바꿨다`, '비밀번호를 [REDACTED:PASSWORD]로 바꿨다'],
  [`비밀번호는 \`${PW}\` 입니다.`, '비밀번호는 `[REDACTED:PASSWORD]` 입니다.'],
  ['암호는 123456 입니다', '암호는 [REDACTED:PASSWORD] 입니다'],
  [`토큰은 ${LONG} 이고 만료는 내일`, '토큰은 [REDACTED:TOKEN] 이고 만료는 내일'],
  [`The password is ${PW}.`, 'The password is [REDACTED:PASSWORD].'],
  [`curl -u admin:${PW} https://example.test`, 'curl -u admin:[REDACTED:PASSWORD] https://example.test'],
  [`curl -sSu "admin:${PW}" https://example.test`, 'curl -sSu "admin:[REDACTED:PASSWORD]" https://example.test'],
  [`curl https://example.test \\\n  --user admin:${PW}`, 'curl https://example.test \\\n  --user admin:[REDACTED:PASSWORD]'],
  [`postgres://u:${PW}@h/db\ncurl -u a:${PW}\n`, 'postgres://u:[REDACTED:PASSWORD]@h/db\ncurl -u a:[REDACTED:PASSWORD]\n'],
  [`curl -u "admin:my pass' ${PW}" https://x.test`, 'curl -u "admin:[REDACTED:PASSWORD]" https://x.test'],
  [`{\\"cmd\\": \\"curl -u 'admin:${PW}'\\"}`, '{\\"cmd\\": \\"curl -u \'admin:[REDACTED:PASSWORD]\'\\"}'],
  [`password=${PW}(9zLm`, 'password=[REDACTED:PASSWORD]'],
  [`password=aB.x(${PW}`, 'password=[REDACTED:PASSWORD]'],
  ['password: tGkQ(zLmPw', 'password: [REDACTED:PASSWORD]'],
  ['DB_PASSWORD=Zx9<kLmPw22', 'DB_PASSWORD=[REDACTED:PASSWORD]'],
  ['DB_PASSWORD=Zx<kLmPw>', 'DB_PASSWORD=[REDACTED:PASSWORD]'],
  ['access_token=1234567', 'access_token=[REDACTED:TOKEN]'],
  ['auth_token: 482913', 'auth_token: [REDACTED:TOKEN]'],
  [`auth: { user: 'a', pass: '${PW}' }`, "auth: { user: 'a', pass: '[REDACTED:PASSWORD]' }"],
  [`{"user":"a","pass":"${PW}"}`, '{"user":"a","pass":"[REDACTED:PASSWORD]"}'],
  ['비밀번호는 ab/Cd3f9! 입니다', '비밀번호는 [REDACTED:PASSWORD] 입니다'],
  [`eyJ${'aB3'.repeat(900)}.eyJ${'cD4'.repeat(8)}.${'eF5'.repeat(8)}`, '[REDACTED:TOKEN]'],
  [`mysql --password ${PW} -h db`, 'mysql --password [REDACTED:PASSWORD] -h db'],
  [`postgres://admin:${PW}@db.example.test:5432/app`, 'postgres://admin:[REDACTED:PASSWORD]@db.example.test:5432/app'],
  [`postgres://admin:${PW}@localhost:5432/app`, 'postgres://admin:[REDACTED:PASSWORD]@localhost:5432/app'],
  [`redis://:${PW}@cache:6379`, 'redis://:[REDACTED:PASSWORD]@cache:6379'],
  [`mongodb+srv://u:p@${PW}/x@cluster/db`, 'mongodb+srv://u:[REDACTED:PASSWORD]@' + `${PW}/x@cluster/db`],
  ['-----BEGIN RSA PRIVATE KEY-----\nmade-up\n-----END RSA PRIVATE KEY-----\n다음 줄', '[REDACTED:PRIVATE_KEY_MATERIAL]\n다음 줄'],
  ['앞 글 -----BEGIN PRIVATE KEY-----\nmade-up', '앞 글 [REDACTED:PRIVATE_KEY_MATERIAL]'],
  [`credentials:\n  user: kim\n  password: ${PW}`, 'credentials:\n  user: kim\n  password: [REDACTED:PASSWORD]'],
  [`credentials:\n  password: ${PW}\n  port: 1`, 'credentials:\n  password: [REDACTED:PASSWORD]\n  port: 1'],
  [`secret: {password: ${PW}}`, 'secret: {password: [REDACTED:PASSWORD]'],
  [`{"credentials":{"password":"${PW}"}}`, '{"credentials":{"password":"[REDACTED:PASSWORD]"}}'],
  [`token=client.getToken(password="${PW}")`, 'token=client.getToken(password="[REDACTED:PASSWORD]")'],
  [`password: |\n  ${PW}\n  ${PW}\nnext: 1`, 'password: |\n  [REDACTED:CREDENTIAL]\nnext: 1'],
  [`APP_SECRETS={"stripe":"${PW}"}`, 'APP_SECRETS={"stripe":"[REDACTED:CREDENTIAL]"}'],
  [`password = process.env.DB_PASSWORD || "${PW}"`, 'password = process.env.DB_PASSWORD || "[REDACTED:CREDENTIAL]"'],
  [`"REDIS_PASS": "${PW}"`, '"REDIS_PASS": "[REDACTED:PASSWORD]"'],
  [`TOKEN="$(vault login token=${PW})"`, 'TOKEN="$(vault login token=[REDACTED:TOKEN])"'],
  [`http GET https://x.test token==${PW}`, 'http GET https://x.test token==[REDACTED:TOKEN]'],
  [`비밀번호는 ${PW}야`, '비밀번호는 [REDACTED:PASSWORD]야'],
  [`비밀번호는 ${PW}고 아이디는 kim`, '비밀번호는 [REDACTED:PASSWORD]고 아이디는 kim'],
  [`비밀번호: ${PW} (임시)`, '비밀번호: [REDACTED:PASSWORD] (임시)'],
  [`password is ${PW} for prod`, 'password is [REDACTED:PASSWORD] for prod'],
  [`password is: ${PW}`, 'password is: [REDACTED:PASSWORD]'],
  ['mysql --password hunter', 'mysql --password [REDACTED:PASSWORD]'],
  [`aws --secret-key ${PW}`, 'aws --secret-key [REDACTED:CREDENTIAL]'],
  [`Authorization: ApiKey ${PW}`, 'Authorization: ApiKey [REDACTED:TOKEN]'],
  [`log\\nghp_${'a1B2'.repeat(9)}`, 'log\\n[REDACTED:TOKEN]'],
  [`x\\npassword=${PW}`, 'x\\npassword=[REDACTED:PASSWORD]'],
  ['x\\n010-1234-5678', 'x\\n[REDACTED:PHONE]'],
  // 설정 줄의 값
  ['secret=app.prod.key', 'secret=[REDACTED:CREDENTIAL]'],
  ['password: Correct.Horse.Secret', 'password: [REDACTED:PASSWORD]'],
  [`password=getIt(${PW})`, 'password=[REDACTED:PASSWORD]'],
  ['password = aB(value);', 'password = [REDACTED:PASSWORD];'],
  [`password={a:${PW}}`, 'password=[REDACTED:PASSWORD]'],
  [`password=<${PW}>`, 'password=[REDACTED:PASSWORD]'],
  ['password={{value}}', 'password=[REDACTED:PASSWORD]'],
  [`PASSWORD=env.${PW}`, 'PASSWORD=[REDACTED:PASSWORD]'],
  ['password=process.env[value', 'password=[REDACTED:PASSWORD]'],
  ['pwd=/value/x', 'pwd=[REDACTED:PASSWORD]'],
  ['password:\n  abcdefghijklmn=', 'password:\n  [REDACTED:PASSWORD]'],
  ["password='$MADEUP2024'", "password='[REDACTED:PASSWORD]'"],
  ['password=process.env.PW||madeup', 'password=[REDACTED:PASSWORD]'],
  [`credentials:\n  password = ${PW}`, 'credentials:\n  password = [REDACTED:PASSWORD]'],
  ['password=secret_value:\n"value": x', 'password=[REDACTED:PASSWORD]\n"[REDACTED:CREDENTIAL]": x'],
  [`token: Map<${PW}>`, 'token: [REDACTED:TOKEN]'],
  [`token==${PW}`, 'token==[REDACTED:TOKEN]'],
  ['key=>abcdef', 'key=>[REDACTED:CREDENTIAL]'],
  [`password=${' '.repeat(80)}${PW}`, `password=${' '.repeat(80)}[REDACTED:PASSWORD]`],
  [`password=a.${'b'.repeat(1_200)}.token`, 'password=[REDACTED:PASSWORD]'],
  [`x-eyJ${'aB3'.repeat(300)}.${'cD4'.repeat(8)}.${'eF5'.repeat(8)}`, 'x-[REDACTED:TOKEN]'],
  [`${'x'.repeat(80)}@example.com`, '[REDACTED:EMAIL]'],
  ['admin-token: madeup', 'admin-token: [REDACTED:TOKEN]'],
  ['next-token: madeup', 'next-token: [REDACTED:TOKEN]'],
  ['BACKEND_TOKEN=7000001', 'BACKEND_TOKEN=[REDACTED:TOKEN]'],
  [`api-key: ""${PW}""`, 'api-key: ""[REDACTED:API_KEY]""'],
  [`password = """${PW}\n${PW}"""`, 'password = """[REDACTED:PASSWORD]"""'],
  [`password = \\"\\"\\"${PW}\\"\\"\\"`, 'password = \\"\\"\\"[REDACTED:PASSWORD]\\"\\"\\"'],
  [`password="$DB""${PW}"`, 'password="[REDACTED:PASSWORD]"'],
  [`password="$DB_HOST""${PW}"`, 'password="$DB_HOST"[REDACTED:PASSWORD]'],
  [`token: x-api-key: ${PW}`, 'token: x-api-key: [REDACTED:API_KEY]'],
  [`password = token = ${PW}`, 'password = token = [REDACTED:TOKEN]'],
  [`Authorization: Bearer: ${PW}`, 'Authorization: Bearer: [REDACTED:TOKEN]'],
  ['pwd:\n  MadeUp:', 'pwd:\n  [REDACTED:PASSWORD]'],
  ['return password==700001', 'return password==[REDACTED:PASSWORD]'],
  ['open(host,password: aB<cD x)', 'open(host,password: [REDACTED:PASSWORD] x)'],
  ['credentials={"token":{"user":"madeup"}}', 'credentials=[REDACTED:CREDENTIAL]"}}'],
  ['credentials={"password":"abcd"}&next=madeup', 'credentials=[REDACTED:CREDENTIAL]'],
  ['secret={token:"x"madeup', 'secret=[REDACTED:CREDENTIAL]'],
  ['secret={token:""\\"made-up-words', 'secret=[REDACTED:CREDENTIAL]'],
  ['pwd=secret: "secret=n""made!up@words', 'pwd=secret: "[REDACTED:CREDENTIAL]"'],
  ['pwd=secret: "secret=n""지어낸값', 'pwd=secret: "[REDACTED:CREDENTIAL]"'],
  ['pwd=secret: "secret=n"""$made-up', 'pwd=secret: "[REDACTED:CREDENTIAL]"'],
  [`{"secret":"key: a"}{"b":"c"} --token "${PW}"`, '{"secret":"[REDACTED:CREDENTIAL]" --token "[REDACTED:TOKEN]"'],
  [`secret="key: a"/DB_PASS="${PW}"`, 'secret="[REDACTED:CREDENTIAL]"/DB_PASS="[REDACTED:PASSWORD]"'],
  [`secret="key: a"|curl -u me:${PW} http://h`, 'secret="[REDACTED:CREDENTIAL]"|curl -u me:[REDACTED:PASSWORD] http://h'],
  [`password="key=a"--token ${PW}`, 'password="[REDACTED:PASSWORD]"--token [REDACTED:TOKEN]'],
  ['password={token:""\\")made-up-words', 'password=[REDACTED:PASSWORD]'],
  [`secret='key=n'&password='made up words' x`, `secret='[REDACTED:CREDENTIAL]'&password='[REDACTED:PASSWORD]' x`],
  ['secret={token:""\\"\\"made-up-words', 'secret=[REDACTED:CREDENTIAL]'],
  [`"password=")${PW}"`, '"password="[REDACTED:PASSWORD]"'],
  ['rows.map(secret=>hmac(secret+"made-up-words"))', 'rows.map(secret=>[REDACTED:CREDENTIAL]"))'],
  [`api-key="".${PW}`, 'api-key=[REDACTED:CREDENTIAL]'],
  [`password="token:""${PW}"`, 'password="[REDACTED:PASSWORD]"'],
  ['password: 지어낸값', 'password: [REDACTED:PASSWORD]'],
  ['token: 지어낸값 (임시)', 'token: [REDACTED:TOKEN] (임시)'],
  ['password=지어낸값은 배포용', 'password=[REDACTED:PASSWORD] 배포용'],
  ['token: 지어낸값을 쓴다', 'token: [REDACTED:TOKEN] 쓴다'],
  ['api_key=필수', 'api_key=[REDACTED:API_KEY]'],
  ['secret={password:"ab"}지어낸값', 'secret=[REDACTED:CREDENTIAL]'],
  ['token: {password:""}:made-up-words', 'token: [REDACTED:TOKEN]'],
  ['password={token:"a b"made-up-words', 'password=[REDACTED:PASSWORD]'],
  [`api_key=token: "password="${PW} 끝`, 'api_key=token: "[REDACTED:TOKEN]" 끝'],
  [`token: "password=")${PW} 끝`, 'token: "[REDACTED:TOKEN]" 끝'],
  ['key={token:""\\지어낸값', 'key=[REDACTED:CREDENTIAL]'],
  [`key=="${PW}"`, 'key=="[REDACTED:CREDENTIAL]"'],
  [`\`REDIS_PASS=${PW}\``, '`REDIS_PASS=[REDACTED:PASSWORD]`'],
  [`\`run --token ${PW}\`, next`, '`run --token [REDACTED:TOKEN]`, next'],
  [`service-name-01.eyJ${'aB3'.repeat(5)}.${'cD4'.repeat(5)}.${'eF5'.repeat(5)}`, 'service-name-01.[REDACTED:TOKEN]'],
  ['one@example.com-two@example.com', '[REDACTED:EMAIL]'],
  [`https://${ghToken}@git.example/a.git`, 'https://[REDACTED:TOKEN]@git.example/a.git'],
  [`http://a[REDACTED:TOKEN]:${PW}@git.example/a.git`, 'http://a[REDACTED:TOKEN]:[REDACTED:PASSWORD]@git.example/a.git'],
  ['("password=a[REDACTED:TOKEN]")', '("password=[REDACTED:PASSWORD]")'],
  [`--password : "${PW}"`, '--password : "[REDACTED:PASSWORD]"'],
  [`--password ="${PW} ${PW}"`, '--password ="[REDACTED:PASSWORD]"'],
  [`--password api-key: ${PW}`, '--password api-key: [REDACTED:API_KEY]'],
  // 문장과 명령
  [`비밀번호는 ${PW}를 입력`, '비밀번호는 [REDACTED:PASSWORD]를 입력'],
  [`비밀번호는 ${PW}을 써`, '비밀번호는 [REDACTED:PASSWORD]을 써'],
  [`비밀번호는 ${PW}도 같아`, '비밀번호는 [REDACTED:PASSWORD]도 같아'],
  [`비밀번호는 ${PW}로만 접속돼`, '비밀번호는 [REDACTED:PASSWORD]로만 접속돼'],
  [`비밀번호는 ${PW}니까`, '비밀번호는 [REDACTED:PASSWORD]니까'],
  [`비밀번호는 ${PW}요`, '비밀번호는 [REDACTED:PASSWORD]요'],
  [`https://token=${PW},Zp4hN8sTq2x@h/a`, 'https://token=[REDACTED:TOKEN],[REDACTED:PASSWORD]@h/a'],
  [`postgres://api_key=${PW};Zp4hN8sTq2x@db/x`, 'postgres://api_key=[REDACTED:API_KEY];[REDACTED:PASSWORD]@db/x'],
  ['https://[REDACTED:TOKEN]@h/a b@1.2', 'https://[REDACTED:TOKEN]@h/a b@1.2'],
  ['https://[REDACTED:TOKEN].example/a@1.2.3', 'https://[REDACTED:TOKEN].example/a@1.2.3'],
  [`curl -u admin:'${PW}' https://x.test`, "curl -u admin:'[REDACTED:PASSWORD]' https://x.test"],
  [`curl -u admin:"${PW}" https://x.test`, 'curl -u admin:"[REDACTED:PASSWORD]" https://x.test'],
  ['http://localhost:3000,admin@example.com', 'http://localhost:3000,[REDACTED:EMAIL]'],
  [`password="$(echo ${PW})"`, 'password="[REDACTED:PASSWORD]"'],
  [`API_KEY="$(printf %s ${PW})"`, 'API_KEY="[REDACTED:API_KEY]"'],
  [`secret="$(echo '${PW}' | base64 -d)"`, 'secret="[REDACTED:CREDENTIAL]"'],
  ["password='$ADMINPASS'", "password='[REDACTED:PASSWORD]'"],
  ['password=$ADMIN', 'password=[REDACTED:PASSWORD]'],
  ['password: values', 'password: [REDACTED:PASSWORD]'],
  [`credentials:\n  db2.password: ${PW}\n  port: 5432`, 'credentials:\n  [REDACTED:CREDENTIAL] [REDACTED:PASSWORD]\n  port: 5432'],
  [`secrets:\r\n  oauth2-token: ${PW}\r\n`, 'secrets:\r\n  [REDACTED:CREDENTIAL] [REDACTED:TOKEN]\r\n'],
  [`credentials: password="${PW} ${PW}" x`, 'credentials: [REDACTED:CREDENTIAL]" x'],
  [`비밀번호: ${['Made', 'Up', 'Secret'].join('.')}`, '비밀번호: [REDACTED:PASSWORD]'],
  [`{"cmd":"mysql --password ${PW}"}`, '{"cmd":"mysql --password [REDACTED:PASSWORD]"}'],
  [`redis://[::1]:${PW}@h`, 'redis://[:[REDACTED:PASSWORD]@h'],
  [`token="Bearer token: "sk-${LONG}-pass x`, 'token="Bearer [REDACTED:TOKEN]" x'],
  [`secret: """key: """${['eyJhbGciOiJub25lIn0', 'eyJtYWRlIjoidXAifQ', 'bWFkZVVwU2ln'].join('.')}.key x`, 'secret: """[REDACTED:CREDENTIAL]""" x'],
  [`{"nextToken": "${PW}"}`, '{"nextToken": "[REDACTED:TOKEN]"}'],
  [`{"pass": "${PW}/x"}`, '{"pass": "[REDACTED:PASSWORD]"}'],
  [`비밀번호: https://example.test/reset?code=${PW}`, '비밀번호: [REDACTED:PASSWORD]'],
  ['pw: 555 123 4567 x', 'pw: [REDACTED:PASSWORD] x'],
  ['mysql --password (555) 123-4567', 'mysql --password [REDACTED:PASSWORD]'],
  [`password: |\n  555 123 4567\n  ${PW}\nname: a`, 'password: |\n  [REDACTED:CREDENTIAL]\nname: a'],
  [`"nextToken": "abc""${PW}" x`, '"nextToken": "[REDACTED:TOKEN]" x'],
  ...SPACED_NUMBERS,
  [`curl -u admin:[REDACTED:TOKEN]${PW} x`, 'curl -u admin:[REDACTED:PASSWORD] x'],
  [`APP_SECRETS={"a":"[REDACTED:TOKEN]${PW}"}`, 'APP_SECRETS={"a":"[REDACTED:CREDENTIAL]"}'],
  [`the password is [REDACTED:TOKEN]${PW}`, 'the password is [REDACTED:PASSWORD]'],
];

const PLAIN: string[] = [
  'curl -u admin:[REDACTED:TOKEN] x', 'APP_SECRETS={"a":"[REDACTED:TOKEN]"}', 'pass: "[REDACTED:TOKEN]"',
  // 코드
  'const token = await getToken();',
  'const token = getToken(user);',
  'function login(user: string, password: string): Promise<void> {}',
  'interface Login { password: string; accessToken?: string; refreshToken: string | null }',
  'const token = getToken(user, options);',
  'login(token=getToken(user, options))',
  'login(password=getPassword())',
  'const token = createHash("sha256").update(value).digest("hex");',
  'const secret = decodeBase64(input);',
  'const token = readToken(\n  user,\n);',
  'token: Promise<string>, secret: Map<string, number>',
  'pass: "10/10", "pass": "all tests", pass: true',
  'if (token === previous) return next;',
  'tokens.map(token => token.trim()).filter(Boolean)',
  'const apiKey = process.env.API_KEY;',
  'password = os.environ["DB_PASSWORD"]',
  'user.password = req.body.password',
  'const schema = { password: z.string().min(8) };',
  'const secret = crypto.randomUUID();',
  'max_tokens=4096',
  'next_token: 128',
  'primary_key=id',
  'const SURE_TOKEN = 80;',
  '설정은 `openaiApiKey: undefined` 다',
  'password_min_length = 8',
  'tokenizer = "wordpiece"',
  'hasPassword && resetPassword()',
  '{"key": "Enter", "code": "Enter"}',
  '{"type":"object","properties":{"password":{"type":"string"}}}',
  'DB_PASSWORD=${DB_PASSWORD}',
  'DB_PASSWORD="$DB_PASSWORD" npm test',
  'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
  'DB_PASSWORD: ${DB_PASSWORD:-}',
  '"Authorization": "Bearer ${MEMENTO_TOKEN}"',
  "expect(visited).toContain('key2:value2');",
  'const CHARS_PER_TOKEN = 2.1;',
  'memento login --token <TOKEN>',
  'curl -u "$USER:$PASS" https://example.test',
  'curl -u user:$PASSWORD https://example.test',
  'docker run -u 1000:1000 -v /data:/data memento',
  'chown -R app:app /srv && sudo -u app:web id',
  // 커밋 sha, 버전, 날짜, 이슈 번호
  '커밋 3078fb26 에서 고쳤다',
  '커밋 3078fb26a1b2c3d4e5f60718293a4b5c6d7e8f90 에서 고쳤다',
  'commit 3078fb26a1b2c3d4e5f60718293a4b5c6d7e8f90',
  'https://github.com/example/repo/commit/3078fb26a1b2c3d4e5f60718293a4b5c6d7e8f90',
  '버전 2.3.21, v24.0.0-rc.1, node >=24',
  '2026-12-30 05:00:12, 2026-12-30T05:00:12.345Z, 20261230',
  'fix(attachment): 복사본 상태를 조회한다 (#1937) (#2204)',
  // 경로와 URL
  'packages/memento-core/src/shared/utils/attachment-egress.ts:42',
  '/home/user/project/token-store/password-reset.md',
  'C:\\work\\secrets-guide\\readme.md',
  'https://example.test:8443/path/to/page?tab=security&lang=ko#password',
  'http://127.0.0.1:9001/@vite/client',
  'http://localhost:3000/@scope/pkg@1.2.3',
  'http://host.test:8080?x=a@b',
  'npm i @memento/core@2.3.21',
  // 숫자가 긴 글
  '계좌 110-234-567890, 3333-01-1234567, 123456-04-123456',
  '주문 번호 202612300001234567, 송장 6012-3456-7890',
  '주문 123456-7890123 이 도착했다',
  '타임스탬프 1767052800000, 1701015000000',
  '합계 1,234,567원, 비율 0.01012345678',
  // 비밀번호와 토큰이라는 낱말이 든 글
  '비밀번호는 8자 이상이어야 합니다',
  '비밀번호는 최소 12자, 숫자와 기호를 섞는다',
  '비밀번호는 bcrypt 로 해시해 저장합니다',
  '비밀번호는 SHA-256으로 저장하지 않습니다',
  '비밀번호를 바꾸는 화면을 고쳤다',
  '비밀번호를 config.json 으로 옮겼다',
  '비밀번호는 DB_PASSWORD 로 읽는다',
  '비밀번호는 docs/v2/auth 로 옮겼다',
  '비밀번호: docs/security/login',
  '비밀번호 reset 링크를 보낸다',
  '비밀번호: 필수',
  '비밀번호: 8자 이상',
  '토큰은 JWT 입니다',
  '토큰은 OAuth2.0 으로 발급한다',
  '토큰은 1시간 뒤 만료된다',
  '토큰 4096 개를 넘기면 줄인다',
  '토큰을 v2.3 부터 쓴다',
  '토큰이 없으면 401 을 돌려준다',
  '암호는 AES256 입니다',
  'API 키를 넣으면 켜진다',
  'The password is required.',
  'password is at least 8 characters',
  '| password | string | 로그인 비밀번호 |',
  'if (token == other1) return;',
  'if (token==null) return;',
  'token => token.id',
  'tokens.map(token=>hash(token))',
  'token: {"type": "string"}',
  'secrets: {"type": "object", "name": "app"}',
  'credentials:\n  username: kim',
  '비밀번호: 필드',
  '비밀번호: bcrypt 로 저장한다',
  '암호: SHA-256 사용',
  '토큰: 만료 시간 3600초',
  '토큰은 JWT고 만료는 1시간',
  'password is hashed for storage',
  'password is sha256-hashed before storing',
  'use the --password option to set',
  'process.env.PORT || "8080abcd"',
  'process.env.DB_PASSWORD || ""',
  'E2E_PASS: true',
  '`"key:value" 형식` 으로 적는다',
  'api_key: API 키 오류',
  'const token: string = readToken();',
  'this.token = createToken(user);',
  'token := newToken(ctx)',
  'nextToken: cursor',
  'maxToken = 4096',
  'credentials:\n  password:\n    file: config.json',
  '<input password="" type="x">',
  "if (typeof token === 'string') {}",
  '비밀번호를 config.json 으로만 관리한다',
  '비밀번호는 bcrypt로만 저장한다',
  '토큰은 JWT도 된다',
  'if (line.startsWith("password:")) {\n  count += 1;\n}\nconsole.log("done");',
  // 일의 번호
  'order id 901231-2234567',
  'run id 010 1234 5678',
  'E2E_PASS=1',
  '{"pass":"approved"}',
  'hasPassword:"false"',
  'http://localhost:${PORT}/@vite/client',
  'http://[::1]:5173/@vite/client',
  '비밀번호: process.env.DB_PASSWORD',
  '비밀번호: config.password',
  'run --max-token 4096',
  'psql --no-password mydb',
  'password="$(op read op://vault/app/password)"',
  'password="$DB_PASSWORD"',
  "if (event.key === 'Enter') run();",
  "typeof key === 'symbol'",
  'const charsPerToken = text.length / count;',
  '`--max-token 4096`, `--model x`',
  '`E2E_PASS=1`',
  'password: 없음',
  'x.startsWith("password:") && y',
  'self.assertIn("key=", matches)',
  'token: {password:""}',
  '{"pass": "tests/a.spec.ts"}',
  '{"authorization": "required"}',
  '{"nextToken": "abc"}',
  'http://localhost:{port}/@vite',
  '비밀번호: https://example.test/reset',
];

describe('글 정리 규칙', () => {
  it.each(MASKED)('가린다: %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each(PLAIN)('그대로 둔다: %s', (text) => {
    expect(redactText(text)).toBe(text);
    expect(redactText(`앞 문장입니다. ${text}\n뒤 문장입니다.`)).toBe(`앞 문장입니다. ${text}\n뒤 문장입니다.`);
  });

  it('글에 없던 글자를 남기지 않는다', () => {
    const own = 'a\uFDD0b';
    expect(redactText(own)).toBe(own);
    expect(redactText(`${own} 555 123 4567 c\n d`)).toBe('a\uFFFDb [REDACTED:PHONE] c\n d');
    for (const [text] of SPACED_NUMBERS) expect(redactText(text)).not.toMatch(/\uFDD0/);
  });

  it('이미 가린 글에 다시 써도 결과가 같다', () => {
    for (const [text] of MASKED) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
  });

  it.each([
    ['const id = url.split("token=")[1]; // 둘째 마디', 'const id = url.split("token="[REDACTED:TOKEN]; // 둘째 마디'],
    ["if (line.includes('token:')||line.includes(x)) { go(); }", "if (line.includes('token:'[REDACTED:TOKEN] { go(); }"],
    ["expect(text).toContain('password:').and more", "expect(text).toContain('password:'[REDACTED:PASSWORD] more"],
    [`echo "password:" ${PW}`, 'echo "password:"[REDACTED:PASSWORD]'],
    ['print("name: token=" + repr(raw))', 'print("name: token=" + repr(raw))'],
    ['f(token="key: a").then(x)', 'f(token="[REDACTED:TOKEN]").then(x)'],
    ['api_key="key=a"&&run b', 'api_key="[REDACTED:API_KEY]"&&run b'],
    ['token: "key: x"를 쓴다', 'token: "[REDACTED:TOKEN]"를 쓴다'],
  ])('이름만 든 글 뒤에 코드가 이어지는 줄: %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it('여러 값이 섞인 긴 글에서 값만 바뀐다', () => {
    // 닫히지 않은 따옴표와 END 가 없는 키 블록은 뒤 글까지 값으로 보므로 뺀다.
    const cases = MASKED.filter(([value]) => !value.includes('닫히지 않은') && !value.startsWith('앞 글'));
    const join = (values: string[]): string => values.map((value) => `설정 줄\n${value}\n끝`).join('\n\n');
    expect(redactText(join(cases.map(([value]) => value)))).toBe(join(cases.map(([, expected]) => expected)));
  });
});

describe('구조가 있는 값', () => {
  it('이름으로 가리고 모양과 순서를 지킨다', () => {
    const input = {
      z: 1,
      env: { dbPassword: PW, 'x-api-key': PW, accessToken: PW, Authorization: `Bearer ${PW}`, clientSecret: PW },
      list: [{ note: `비밀번호는 ${PW} 입니다` }, 2, null, true],
      a: 'keep',
    };

    const output = redactStructured(input);

    expect(output).toEqual({
      z: 1,
      env: {
        dbPassword: '[REDACTED:PASSWORD]',
        'x-api-key': '[REDACTED:API_KEY]',
        accessToken: '[REDACTED:TOKEN]',
        Authorization: '[REDACTED:TOKEN]',
        clientSecret: '[REDACTED:CREDENTIAL]',
      },
      list: [{ note: '비밀번호는 [REDACTED:PASSWORD] 입니다' }, 2, null, true],
      a: 'keep',
    });
    expect(Object.keys(output as object)).toEqual(Object.keys(input));
  });

  it('이름과 식별자에 이름을 붙여 적은 값을 가린다', () => {
    expect(redactStructured({ request_id: `password=${PW}`, [`token: ${PW}`]: 1, session_id: 'cache_key:12' })).toEqual({
      request_id: 'password=[REDACTED:PASSWORD]', 'token: [REDACTED:TOKEN]': 1, session_id: 'cache_key:12',
    });
  });

  it.each([
    'arn:aws:secretsmanager:us-east-1:000000000000:secret:prod/app-AbCdEf',
    'arn:aws:secretsmanager:us-east-1:000000000000:secret:web-Ab3dEf', 'user:password:reset', 'repo:secret:scan',
    'k8s:default:secret:web-tls', 'token:read', 'session-token:12',
  ])('`:` 로 마디를 이은 이름과 식별자는 그대로 둔다: %s', (id) => {
    expect(redactStructured({ [id]: true, session_id: id })).toEqual({ [id]: true, session_id: id });
  });

  it('빈칸 없이 붙은 값은 영문과 숫자가 섞인 긴 글이면 가린다', () => {
    expect(redactStructured({ session_id: `token:${PW}` })).toEqual({ session_id: 'token:[REDACTED:TOKEN]' });
  });

  it('이름과 식별자 칸은 토큰 모양인 값만 가리고 항목 수를 지킨다', () => {
    const first = `sk-${LONG}`;
    const second = `sk-${LONG}b`;
    expect(redactStructured({ [first]: 1, [second]: 2, session_id: first, trace_id: 'f'.repeat(32) })).toEqual({
      '[REDACTED:API_KEY]': 1, '[REDACTED:API_KEY]#1': 2, session_id: '[REDACTED:API_KEY]', trace_id: 'f'.repeat(32),
    });
    const taken = { '[REDACTED:API_KEY]#1': 'a', [first]: 'b', [second]: 'c' };
    expect(Object.values(redactStructured(taken) as object)).toEqual(['a', 'b', 'c']);
    const names = { pk_agent_session_index: 1, project_id: 'example.com/acme/sk-learn-platform-demo' };
    expect(redactStructured(names)).toEqual(names);
  });

  it('pass 와 token 칸은 값의 모양을 함께 본다', () => {
    expect(redactStructured({ smtp: { user: 'a', pass: PW }, accessToken: 482913, result: { pass: 12, fail: 0 } })).toEqual({
      smtp: { user: 'a', pass: '[REDACTED:PASSWORD]' }, accessToken: '[REDACTED:TOKEN]', result: { pass: 12, fail: 0 },
    });
    const states = {
      pass: 'approved', E2E_PASS: 'completed', first_pass: 'successful', smoke_pass: 'tests/a.spec.ts',
      hasPassword: 'false', hasToken: 'true', nextToken: 'abc', authorization: 'required',
    };
    expect(redactStructured(states)).toEqual(states);
    expect(redactStructured({ app_pass: PW, nextToken: PW, authorization: PW })).toEqual({
      app_pass: '[REDACTED:PASSWORD]', nextToken: '[REDACTED:TOKEN]', authorization: '[REDACTED:TOKEN]',
    });
  });

  it('비밀이 아닌 값은 그대로 둔다', () => {
    const input = {
      hasPassword: true, maxTokens: 4096, nextToken: 12, pwd: '/home/user/project', key: 'Enter',
      event_id: `evt-${'0123456789abcdef'.repeat(2)}`, commit_sha256: 'ab'.repeat(32), token_budget: 4096, secret: null,
    };
    expect(redactStructured(input)).toEqual(input);
  });

  it('빈칸을 넣어 쓴 번호가 든 값도 한 번 센다', () => {
    const counts = (content: string) => redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: { content, content_format: 'text' },
    })).metadata;

    expect(counts('password="555 123 4567"')).toEqual([{ rule: 'PASSWORD', count: 1 }]);
    expect(counts('901231 - 1234567, 010 1234 5678')).toEqual([{ rule: 'CREDENTIAL', count: 1 }, { rule: 'PHONE', count: 1 }]);
  });

  it('수집 이벤트는 같은 규칙으로 가리고 센다', () => {
    const result = redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: { content: `DB_PASSWORD=${PW}\n010-1234-5678`, content_format: 'text' },
    }));

    expect(result.metadata).toEqual([{ rule: 'PASSWORD', count: 1 }, { rule: 'PHONE', count: 1 }]);
    expect(result).toMatchObject({
      action: 'REDACTED',
      event: { payload: { content: 'DB_PASSWORD=[REDACTED:PASSWORD]\n[REDACTED:PHONE]' } },
    });
  });
});

describe('긴 글', () => {
  const units = [
    'a', '1', 'a.', 'a@', '@a.', '"', "'", '\\"', '\\', ' ', '\n', '-', '--', '_', '가', ':', '://', 'a:', '한 글 ', '555 123 4567 ', '555 123 4567.', '901231 - 1234567.',
    'password', 'password ', 'password=', 'password="', "password='", 'password="\\', '"password":', 'password=" \\"', 'token: ', 'secret', 'secret_', 'secret=',
    'api key', 'api_', 'private_', 'x_PASS=', 'x_PASS="', '--token ', '--a-', 'postgres://', 'postgres://a:', 'postgres://a:b', 'a://:', 'a+',
    'curl ', 'curl -u ', ' -u a:b', ' -u a:b\\\n', '비밀번호', '비밀번호 ', '비밀번호는 ', '비밀번호는 a1', '비밀번호는 a1b2.', 'password is ', 'password is a1',
    '주민번호', '주민번호 1', '901231-', '010-', '010-1234-', '+82 ', '+1 ', '123-', 'Bearer ', 'Bearer a', 'eyJ', '-eyJ', ' eyJ', 'pass:"', 'pass: "a1b2" ', 'curl -u "a:', ' -u "a:b', 'password: aB.c(', 'password:a.b("', 'password: A<', 'eyJaaaaaaaa.', 'sk-', '-sk-', 'ghp_',
    'github_pat_', '-----BEGIN ', '-----BEGIN PRIVATE KEY-----', '-----BEGIN A A ', 'service-account', 'commit ', 'Aa1', 'f', 'f'.repeat(31) + ' ', '<', '${', '$(', 'a.b',
    'token={a:', 'token="$(', 'token=a.b(', 'token:\n token:', 'password: |\n  a\n', 'SECRETS={', 'SECRETS={"a":"', 'process.env.X || "', '\\n', '\\nghp_', 'token==', 'X_PASS: ', 'password is: ',
    'token = ', 'password=\n', 'const token=', 'const a = {', 'f(token=', 'f(a, ', 'x.token = ', 'eyJaaaaaaaa-', '-eyJaaaaaaaa', 'eyJaaaaaaaa.aaaaaaaa.', 'a%', '%@a.', 'order id ', "curl -u a:'", " -u a:'b", '비밀번호는 a1b2c3d4를 ',
    'token:password="', 'token:password="a ', 'token=>', 'key=]', 'password={"a":', 'credentials:\n  a: ', 'credentials:\n  password: ', 'api key=', 'http://[', 'http://[::1]:', 'x --password "', 'password="a"', 'key=\'\'', 'password:\n', 'a.a.', 'secret=$(cat -a ',
  ];

  it.each(units.map((unit) => [JSON.stringify(unit), unit]))('32KB 를 채운 %s 를 짧은 시간에 끝낸다', (_name, unit) => {
    const text = unit.repeat(Math.ceil(32 * 1024 / unit.length));
    const startedAt = performance.now();
    redactText(text);
    redactText(`${text}!`);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it.each(['token==', 'token={a:', 'SECRETS={"a":"', 'password:a.b("', 'token:password="a ', 'credentials:\n  password: ', 'secret=$(cat -a ', 'http://[::1]:', 'password="a"', 'key="', 'password="""'])('256KB 를 채운 %s 도 길이에 비례해 끝낸다', (unit) => {
    const text = unit.repeat(Math.ceil(256 * 1024 / unit.length));
    const startedAt = performance.now();
    redactText(text);
    expect(performance.now() - startedAt).toBeLessThan(2_500);
  });
});
