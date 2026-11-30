import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { handler, MAX_ATTACHMENT_BYTES } from '../src/contactUsFormProcessor/index.js';

const require = createRequire(new URL('../src/contactUsFormProcessor/package.json', import.meta.url));
const { S3Client, GetObjectCommand, GetObjectTaggingCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { SESv2Client } = require('@aws-sdk/client-sesv2');

process.env.AWS_ACCESS_KEY_ID = 'example-test-key-id';
process.env.AWS_SECRET_ACCESS_KEY = 'example-test-key';
delete process.env.AWS_SESSION_TOKEN;
delete process.env.AWS_PROFILE;
process.env.AWS_REGION = 'us-east-1';
process.env.AttachmentBucket = 'contact-attachment-tests';
process.env.AttachmentsEnabled = 'Yes';

const pdf = Buffer.from('%PDF-1.7\n');
const completionToken = 'a'.repeat(43);
const id = createHash('sha256').update(completionToken).digest('hex');
const complete = () => handler({ resource: '/complete', body: JSON.stringify({ completionToken }) });

function acceptCaptcha(t) {
    t.mock.method(https, 'request', (_, callback) => ({
        on() {},
        write() {},
        end() {
            const result = new EventEmitter();
            result.setEncoding = () => {};
            callback(result);
            result.emit('data', '{"success":true,"score":0.9}');
            result.emit('end');
        }
    }));
}

function submit(fields) {
    return handler({ resource: '/', body: JSON.stringify({ 'g-recaptcha-response': 'test', ...fields }) });
}

test('attachment submission signs the exact length and write-once headers', async (t) => {
    acceptCaptcha(t);
    const put = t.mock.method(S3Client.prototype, 'send', async () => ({}));
    const result = await submit({ attachment: { name: 'file.pdf', size: MAX_ATTACHMENT_BYTES } });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    const { completionToken, completionExpiresAt, upload } = JSON.parse(result.body);
    assert.match(completionToken, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(upload.headers, { 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
    const url = new URL(upload.url);
    const keyId = createHash('sha256').update(completionToken).digest('hex');
    assert.equal(url.pathname, `/attachments/${keyId}`);
    assert.equal(upload.url.includes(completionToken), false);
    assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match');
    assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
    assert.equal(url.searchParams.has('x-amz-checksum-crc32'), false);
    assert.equal(put.mock.callCount(), 1);
    const [command] = put.mock.calls[0].arguments;
    assert.equal(command.input.Key, `pending/${keyId}/submission.json`);
    const record = JSON.parse(command.input.Body);
    assert.equal(record.size, MAX_ATTACHMENT_BYTES);
    assert.equal(record.expiresAt, Date.parse(completionExpiresAt));
    assert.equal(command.input.Body.includes(completionToken), false);

    const oversized = await submit({ attachment: { name: 'file.pdf', size: MAX_ATTACHMENT_BYTES + 1 } });
    assert.equal(oversized.statusCode, 400);
    assert.equal(put.mock.callCount(), 1);
});

test('text-only submission still sends immediately without S3', async (t) => {
    acceptCaptcha(t);
    const s3 = t.mock.method(S3Client.prototype, 'send', async () => assert.fail('Unexpected S3 call'));
    const send = t.mock.method(SESv2Client.prototype, 'send', async () => ({ MessageId: 'message' }));
    const result = await submit({ message: 'Hello' });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), { MessageId: 'message' });
    assert.equal(send.mock.calls[0].arguments[0].input.Content.Simple.Attachments, undefined);
    assert.equal(s3.mock.callCount(), 0);
});

test('disabled attachments reject attachment and completion requests without AWS calls', async (t) => {
    process.env.AttachmentsEnabled = 'No';
    t.after(() => {
        process.env.AttachmentsEnabled = 'Yes';
    });
    acceptCaptcha(t);
    const s3 = t.mock.method(S3Client.prototype, 'send', async () => assert.fail('Unexpected S3 call'));
    const ses = t.mock.method(SESv2Client.prototype, 'send', async () => assert.fail('Unexpected SES call'));

    const submission = await submit({ attachment: { name: 'file.pdf', size: pdf.length } });
    assert.equal(submission.statusCode, 400);
    assert.deepEqual(JSON.parse(submission.body), { message: 'Attachments are disabled' });

    const completion = await complete();
    assert.equal(completion.statusCode, 404);
    assert.deepEqual(JSON.parse(completion.body), { message: 'Not found' });
    assert.equal(s3.mock.callCount(), 0);
    assert.equal(ses.mock.callCount(), 0);
});

function s3ForCompletion(t, { scanStatus, expiresAt = Date.now() + 60_000, content = pdf } = {}) {
    let claimed = false;
    return t.mock.method(S3Client.prototype, 'send', async (command) => {
        const { Key, IfNoneMatch } = command.input;
        if (command instanceof GetObjectTaggingCommand) {
            assert.equal(Key, `attachments/${id}`);
            return { TagSet: scanStatus ? [{ Key: 'GuardDutyMalwareScanStatus', Value: scanStatus }] : [] };
        }
        if (command instanceof PutObjectCommand) {
            assert.equal(Key, `pending/${id}/claimed`);
            assert.equal(IfNoneMatch, '*');
            if (claimed) {
                throw Object.assign(new Error('Already claimed'), { name: 'PreconditionFailed' });
            }
            claimed = true;
            return {};
        }
        assert.ok(command instanceof GetObjectCommand);
        const body = Key === `pending/${id}/submission.json`
            ? Buffer.from(JSON.stringify({
                fields: { message: 'Hello' }, fileName: 'file.pdf', contentType: 'application/pdf',
                size: pdf.length, expiresAt
            }))
            : content;
        return { ContentLength: body.length, Body: { transformToByteArray: async () => body } };
    });
}

test('completion blocks pending and failed scans, expired submissions, and invalid attachments', async (t) => {
    for (const [label, options, statusCode, s3Calls] of [
        ['scan pending', {}, 202, 2],
        ['scan failed', { scanStatus: 'FAILED' }, 422, 2],
        ['expired', { scanStatus: 'NO_THREATS_FOUND', expiresAt: 0 }, 410, 1],
        ['wrong format', { scanStatus: 'NO_THREATS_FOUND', content: Buffer.alloc(pdf.length) }, 400, 3]
    ]) {
        await t.test(label, async (t) => {
            const s3 = s3ForCompletion(t, options);
            const send = t.mock.method(SESv2Client.prototype, 'send', async () => assert.fail('Unexpected send'));
            const result = await complete();
            assert.equal(result.statusCode, statusCode);
            if (statusCode === 202) {
                assert.deepEqual(JSON.parse(result.body), { status: 'scan_pending' });
            }
            assert.equal(s3.mock.callCount(), s3Calls);
            assert.equal(send.mock.callCount(), 0);
        });
    }
});

test('malware detection sends the original message once with a warning and no attachment', async (t) => {
    const s3 = s3ForCompletion(t, { scanStatus: 'THREATS_FOUND' });
    const send = t.mock.method(SESv2Client.prototype, 'send', async function (command) {
        assert.equal(await this.config.maxAttempts(), 1);
        const { Attachments, Body } = command.input.Content.Simple;
        assert.equal(Attachments, undefined);
        assert.equal(Body.Text.Data, 'message: Hello\n\nNote: The attachment was excluded due to malware detection.\n');
        return { MessageId: 'message' };
    });

    const results = await Promise.all([complete(), complete()]);
    assert.deepEqual(results.map(({ statusCode }) => statusCode).sort(), [200, 409]);
    assert.equal(send.mock.callCount(), 1);
    for (const { arguments: [command] } of s3.mock.calls) {
        if (command instanceof GetObjectCommand) {
            assert.equal(command.input.Key, `pending/${id}/submission.json`);
        }
    }
});

test('only the winning completion sends the clean attachment', async (t) => {
    s3ForCompletion(t, { scanStatus: 'NO_THREATS_FOUND' });
    const send = t.mock.method(SESv2Client.prototype, 'send', async function (command) {
        assert.equal(await this.config.maxAttempts(), 1);
        assert.deepEqual(command.input.Content.Simple.Attachments[0].RawContent, pdf);
        return { MessageId: 'message' };
    });
    const results = await Promise.all([complete(), complete()]);
    assert.deepEqual(results.map(({ statusCode }) => statusCode).sort(), [200, 409]);
    assert.equal(send.mock.callCount(), 1);
});

test('an uncertain SES failure leaves the completion claimed', async (t) => {
    s3ForCompletion(t, { scanStatus: 'NO_THREATS_FOUND' });
    const send = t.mock.method(SESv2Client.prototype, 'send', async () => {
        throw new Error('Uncertain delivery');
    });
    t.mock.method(console, 'error', () => {});
    const failed = await complete();
    assert.equal(failed.statusCode, 500);
    assert.equal((await complete()).statusCode, 409);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(console.error.mock.callCount(), 1);
});
