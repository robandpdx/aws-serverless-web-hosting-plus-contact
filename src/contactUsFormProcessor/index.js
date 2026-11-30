import https from 'node:https';
import querystring from 'node:querystring';
import { createHash, randomBytes } from 'node:crypto';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { S3Client, PutObjectCommand, GetObjectCommand, GetObjectTaggingCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const UPLOAD_URL_EXPIRES_SECONDS = 300;
const COMPLETION_WINDOW_MS = 15 * 60 * 1000;
const SCAN_STATUS_TAG = 'GuardDutyMalwareScanStatus';

// Keyed by lowercase file extension; the extension determines the accepted content type.
const ALLOWED_TYPES = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    pdf: 'application/pdf',
    heic: 'image/heic',
    tif: 'image/tiff',
    tiff: 'image/tiff'
};
const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'];

const corsHeaders = {
    "Access-Control-Allow-Methods": "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Credentials": "true",
    "Cache-Control": "no-store"
};

const sesClient = new SESv2Client({});
const completionSesClient = new SESv2Client({ maxAttempts: 1 });
const s3Client = new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' });

function response(statusCode, body) {
    return {
        statusCode,
        headers: corsHeaders,
        body: JSON.stringify(body)
    };
}

class ClientError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

function verifyRecaptcha(postData) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: 'www.google.com',
            port: 443,
            path: '/recaptcha/api/siteverify',
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData)
            }
        }, (res) => {
            res.setEncoding('utf8');
            let responseBody = '';
            res.on('data', (chunk) => {
                responseBody += chunk;
            });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(responseBody));
                } catch (error) {
                    reject(error);
                }
            });
        });

        req.on('error', reject);
        req.write(postData);
        req.end();
    });
}

function parseBody(event) {
    if (!event.body) {
        throw new ClientError(400, 'Missing request body');
    }
    const body = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    try {
        return JSON.parse(body);
    } catch {
        throw new ClientError(400, 'Request body must be valid JSON');
    }
}

export function sanitizeFileName(name) {
    const cleaned = String(name).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
    return cleaned.slice(-100) || 'attachment';
}

export function validateAttachmentRequest(attachment) {
    if (typeof attachment !== 'object' || attachment === null) {
        throw new ClientError(400, 'Invalid attachment');
    }
    const fileName = sanitizeFileName(attachment.name || '');
    const extension = fileName.includes('.') ? fileName.split('.').pop().toLowerCase() : '';
    const contentType = ALLOWED_TYPES[extension];
    if (!contentType) {
        throw new ClientError(400, 'Attachment must be a JPEG, PDF, HEIC or TIFF file');
    }
    const size = Number(attachment.size);
    if (!Number.isInteger(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) {
        throw new ClientError(400, 'Attachment must be no larger than 5MB');
    }
    return { fileName, contentType, size };
}

// Verifies the file's magic bytes match the declared content type.
export function matchesContentType(buffer, contentType) {
    switch (contentType) {
        case 'image/jpeg':
            return buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
        case 'application/pdf':
            return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
        case 'image/tiff': {
            const header = buffer.subarray(0, 4).toString('hex');
            return header === '49492a00' || header === '4d4d002a';
        }
        case 'image/heic': {
            if (buffer.length < 16 || buffer.subarray(4, 8).toString('latin1') !== 'ftyp') {
                return false;
            }
            const boxSize = Math.min(buffer.readUInt32BE(0), buffer.length);
            // ftyp box: major brand at 8, minor version at 12, compatible brands from 16
            for (let offset = 8; offset + 4 <= boxSize; offset += offset === 8 ? 8 : 4) {
                if (HEIC_BRANDS.includes(buffer.subarray(offset, offset + 4).toString('latin1'))) {
                    return true;
                }
            }
            return false;
        }
        default:
            return false;
    }
}

export function formatMessage(fields) {
    return Object.keys(fields).map((key) => `${key}: ${fields[key]}`).join('\n') + '\n';
}

function replyToAddresses(fields) {
    const email = typeof fields.email === 'string' ? fields.email.trim() : '';
    return /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email) ? [email] : undefined;
}

async function sendEmail(fields, { attachment, malwareDetected = false } = {}) {
    const message = formatMessage(fields);
    const text = malwareDetected
        ? `${message}\nNote: The attachment was excluded due to malware detection.\n`
        : message;
    const simple = {
        Subject: { Data: process.env.Subject, Charset: 'UTF-8' },
        Body: { Text: { Data: text, Charset: 'UTF-8' } }
    };
    if (attachment) {
        simple.Attachments = [{
            RawContent: attachment.content,
            FileName: attachment.fileName,
            ContentType: attachment.contentType,
            ContentDisposition: 'ATTACHMENT',
            ContentTransferEncoding: 'BASE64'
        }];
    }
    const client = attachment || malwareDetected ? completionSesClient : sesClient;
    return client.send(new SendEmailCommand({
        FromEmailAddress: process.env.FromEmailAddress,
        Destination: { ToAddresses: [process.env.ToEmailAddress] },
        ReplyToAddresses: replyToAddresses(fields),
        Content: { Simple: simple }
    }));
}

function attachmentKeys(completionToken) {
    const id = createHash('sha256').update(completionToken).digest('hex');
    return {
        submission: `pending/${id}/submission.json`,
        claim: `pending/${id}/claimed`,
        attachment: `attachments/${id}`
    };
}

async function handleSubmit(event) {
    const inputData = parseBody(event);
    if (inputData.attachment != null && process.env.AttachmentsEnabled !== 'Yes') {
        throw new ClientError(400, 'Attachments are disabled');
    }
    const postData = querystring.stringify({
        'secret': process.env.ReCaptchaSecret,
        'response': inputData['g-recaptcha-response']
    });
    const captchaResponse = await verifyRecaptcha(postData);
    if (!captchaResponse.success || captchaResponse.score <= 0.5) {
        return response(500, {message: 'Invalid recaptcha or low trust score'});
    }

    const { attachment, ...fields } = inputData;
    delete fields['g-recaptcha-response'];

    if (attachment === undefined || attachment === null) {
        const sesResponse = await sendEmail(fields);
        return response(200, { MessageId: sesResponse.MessageId });
    }

    const { fileName, contentType, size } = validateAttachmentRequest(attachment);
    const completionToken = randomBytes(32).toString('base64url');
    const keys = attachmentKeys(completionToken);
    const bucket = process.env.AttachmentBucket;
    const expiresAt = Date.now() + COMPLETION_WINDOW_MS;
    const url = await getSignedUrl(s3Client, new PutObjectCommand({
        Bucket: bucket,
        Key: keys.attachment,
        ContentLength: size,
        ContentType: contentType,
        IfNoneMatch: '*'
    }), {
        expiresIn: UPLOAD_URL_EXPIRES_SECONDS,
        signableHeaders: new Set(['content-length', 'content-type', 'if-none-match'])
    });
    await s3Client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: keys.submission,
        IfNoneMatch: '*',
        Body: JSON.stringify({ fields, fileName, contentType, size, expiresAt }),
        ContentType: 'application/json'
    }));
    return response(200, {
        completionToken,
        completionExpiresAt: new Date(expiresAt).toISOString(),
        upload: { url, headers: { 'Content-Type': contentType, 'If-None-Match': '*' } }
    });
}

async function readObject(bucket, key) {
    try {
        const result = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (result.ContentLength > MAX_ATTACHMENT_BYTES) {
            throw new ClientError(400, 'Attachment must be no larger than 5MB');
        }
        return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
        if (error.name === 'NoSuchKey') {
            return null;
        }
        throw error;
    }
}

async function readScanStatus(bucket, key) {
    try {
        const { TagSet } = await s3Client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }));
        return TagSet?.find(({ Key }) => Key === SCAN_STATUS_TAG)?.Value;
    } catch (error) {
        if (error.name === 'NoSuchKey') {
            throw new ClientError(400, 'Attachment has not been uploaded');
        }
        throw error;
    }
}

async function claimCompletion(bucket, key) {
    try {
        await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, IfNoneMatch: '*' }));
    } catch (error) {
        if (error.name === 'PreconditionFailed' || error.name === 'ConditionalRequestConflict') {
            throw new ClientError(409, 'Submission has already been claimed for delivery');
        }
        throw error;
    }
}

async function handleComplete(event) {
    const completionToken = parseBody(event)?.completionToken;
    if (typeof completionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(completionToken)) {
        throw new ClientError(400, 'Invalid completion token');
    }

    const keys = attachmentKeys(completionToken);
    const bucket = process.env.AttachmentBucket;
    const submissionData = await readObject(bucket, keys.submission);
    if (!submissionData) {
        throw new ClientError(404, 'Submission not found');
    }

    const { fields, fileName, contentType, size, expiresAt } = JSON.parse(submissionData.toString('utf8'));
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
        throw new ClientError(410, 'Submission has expired');
    }
    const scanStatus = await readScanStatus(bucket, keys.attachment);
    if (scanStatus === undefined) {
        return response(202, { status: 'scan_pending' });
    }
    const malwareDetected = scanStatus === 'THREATS_FOUND';
    if (!malwareDetected && scanStatus !== 'NO_THREATS_FOUND') {
        throw new ClientError(422, 'Attachment did not pass malware scanning');
    }

    let attachment;
    if (!malwareDetected) {
        const content = await readObject(bucket, keys.attachment);
        if (!content) {
            throw new ClientError(400, 'Attachment has not been uploaded');
        }
        if (content.length !== size) {
            throw new ClientError(400, 'Attachment size does not match the submission');
        }
        if (!matchesContentType(content, contentType)) {
            throw new ClientError(400, 'Attachment content does not match its file type');
        }
        attachment = { content, fileName, contentType };
    }

    // Keep the claim even if SES fails: a timed-out send may already have succeeded.
    await claimCompletion(bucket, keys.claim);
    const sesResponse = await sendEmail(fields, { attachment, malwareDetected });
    return response(200, { MessageId: sesResponse.MessageId });
}

export const handler = async(event) => {
    try {
        if (event.resource === '/complete') {
            if (process.env.AttachmentsEnabled !== 'Yes') {
                throw new ClientError(404, 'Not found');
            }
            return await handleComplete(event);
        }
        return await handleSubmit(event);
    } catch (error) {
        if (error instanceof ClientError) {
            return response(error.statusCode, { message: error.message });
        }
        console.error('Contact form request failed', { name: error.name, requestId: error.$metadata?.requestId });
        return response(500, { message: 'Contact form request failed' });
    }
};
