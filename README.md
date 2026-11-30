# AWS serverless web hosting + contact form
So you want to create a static website and host it in [AWS](https://aws.amazon.com/). You want SSL and a basic contact form protected by [Google reCaptcha](https://www.google.com/recaptcha/). Well, to make this all happen you need to configure the following [AWS](https://aws.amazon.com/) services: [Route53, S3](https://aws.amazon.com/route53/), [CloudFront](https://aws.amazon.com/cloudfront/), [AWS Certificate Manager](https://aws.amazon.com/certificate-manager/), [SES](https://aws.amazon.com/ses/), [Lambda](https://aws.amazon.com/lambda/), [API Gateway](https://aws.amazon.com/api-gateway/), and [IAM](https://aws.amazon.com/iam/). That's a bit overwhelming, just for a simple static website!

This project solves all of this by providing an [AWS sam](https://aws.amazon.com/serverless/sam/) template that sets up all the necessary infrastructure for serverless web hosting on AWS, including a contact form protected by [Google reCaptcha](https://www.google.com/recaptcha/). There is also a [GitHub actions workflow](https://github.com/features/actions) to setup continuous delivery. The stack deploys the following:

- S3 bucket to host the static web files
- CloudFront distribution so you can add an SSL/TLS certificate
- SSL/TLS certificate
- Route53 record in your hosted zone
- API gateway to broker the 
- Lambda funtion to process contact form
- SES domain identity (with DKIM records in Route53) to send email from the contact form
- Private S3 bucket for temporary contact form attachment uploads
- Edge lamda for better SEO
- IAM user with permissions to deploy from github actions

This stack does not deploy a website. You'll need to deploy your static site to the s3 bucket after you deploy this stack.

[![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/riznob/aws-serverless-web-hosting-plus-contact/blob/master/LICENSE)

## Prerequisites
- [AWS account](https://aws.amazon.com/)
- [Hosted zone in Route53](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/CreatingHostedZone.html)
- [GitHub account](https://github.com)
- Setup reCaptcha v2 here: [https://www.google.com/recaptcha/admin](https://www.google.com/recaptcha/admin). Note both the client and server side site keys. See the [recaptcha documentation](https://developers.google.com/recaptcha/docs/invisible) for more details.
- [AWS sam cli](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html)
- [Setup a named profile for sam cli](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-profiles.html). Let's assume your named profile is called `sidney`.
- [Node.js](https://nodejs.org/en/) [v22](https://github.com/nvm-sh/nvm)

## Deploying to AWS
There are 2 resources that need to be deployed in us-east-1 region; 1) [SSL/TLS Certificate](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html#https-requirements-aws-region), and 2) [edge lambda](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-requirements-limits.html#lambda-requirements-cloudfront-triggers) for SEO. Everything else can be deployed in your region of choice. Therefore, if you want to deploy to any AWS region other than us-east-1, you need to deploy 2 stacks; one stack for the resources that need to be in us-east-1 and another stack in your chosen region. If your region of choice is us-east-1 you need only deploy one stack, and that's a wee bit simpler.

### us-east-1 region only (single stack, recommended)
1. run `export AWS_PROFILE=sidney`
1. run `sam build`
1. run `sam deploy --guided --capabilities CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND`

Leave the `EdgeLambdaArn` and `SSLCertificateArn` blank.

### If your region of choice is not us-east-1 (two stacks)
#### Deploy resouces to us-east-1
1. run `export AWS_PROFILE=sidney`
1. run `sam build -t template-east.yaml`
1. run `sam deploy -t template-east.yaml --guided`
1. Note the output values of `SSLCertificateArn` and `EdgeLambdaArn`
1. run `sam build --use-container`
1. run `sam deploy --guided --capabilities CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND`, using the output values of the us-east-1 stack as parameters for this stack.
1. Refer to the [Stack Parameters](#stack-parameters) section below.

### Stack Parameters
| Parameter | Description |
| --------- | ----------- |
| Stack Name | Name of the stack |
| AWS Region | Region where stack will be deployed |
| DomainName | Domain name of hosted zone |
| HostedZoneId | HostedZoneId found in Route53 |
| EnableAttachments | Set to `Yes` to deploy the private upload bucket, attachment processing, and GuardDuty Malware Protection for S3. Defaults to `No`. |
| Subject | Subject of the email sent from web form |
| ToEmailAddress | Email address where web form will send emails |
| ReCaptchaServerSecret | Get this from reCaptcha |
| EdgeLambdaArn | Not needed if deploying 1 stack to us-east-1 |
| SSLCertificateArn | Not needed if deploying 1 stack to us-east-1 |
| Confirm changes before deploy [y/N]: | N |
| Allow SAM CLI IAM role creation [Y/n]: | Y |
| Disable rollback [y/N]: | N |
| ContactUsFunction may not have authorization defined, Is this okay? [y/N]: | N, Don't worry, we have reCaptcha |
| Save arguments to configuration file [Y/n]: | Y |
| SAM configuration file [samconfig.toml]: | Y |
| SAM configuration environment [default]: | Y |

## GitHub actions continuous delivery
Use the [GitHub actions worklflow](.github/workflows/main.yml) to setup continuous delivery from your website GitHub repo to your S3 bucket. This workflow is made to build a [Jekyll](https://jekyllrb.com/) website, but you can modify it to build your static site generator of choice.

Look at the output of the cloudformation stack to find the `IAMUser`. Then setup [AWS programatic credentials](https://docs.aws.amazon.com/general/latest/gr/aws-sec-cred-types.html#access-keys-and-secret-access-keys) for that user. AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, should be [set as encrypted secrets on your website GitHub repo](https://docs.github.com/en/actions/reference/encrypted-secrets).

Look at the output of the cloudformation stack to find the `CloudFrontDistributionId` and `S3Bucket`. Edit `.github/workflows/main.yml` with those values. Region too.

Look at the output of the cloudformation stack to find the `APIUrl`. Use the `APIUrl` in your contact form to post the form contents.

## Contact form API
Email is sent through SES from `no-reply@<DomainName>`. If the form includes a valid `email` field, it is used as the Reply-To address. Your SES account must be out of the [sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), or `ToEmailAddress` must be a verified identity.

POST a JSON body with your form fields and `g-recaptcha-response` to `APIUrl`. If there is no attachment, the email is sent right away.

Attachments are disabled by default. Set `EnableAttachments=Yes` during deployment to create the private upload bucket and scanning resources, enable attachment handling, and add the `/complete` endpoint. With attachments disabled, the contact form and email continue to work without deploying attachment infrastructure.

To include one optional attachment (JPEG, PDF, HEIC or TIFF, up to 5MB) when `EnableAttachments=Yes`:
1. Add `"attachment": {"name": "<file name>", "size": <bytes>}` to the JSON body. The response contains `completionToken`, `completionExpiresAt` (an ISO timestamp), and `upload` (`url` and `headers`). Keep the token and URL out of logs.
1. Upload the raw `File` as the body of a `PUT` to `upload.url` using `upload.headers` (for example, `fetch(upload.url, { method: 'PUT', headers: upload.headers, body: file })`). Do not use `FormData` or set `Content-Length` yourself; the browser provides the signed file size. The URL expires after five minutes and cannot overwrite a successful upload. S3 CORS allows `https://<HostName>.<DomainName>`; the signed URL, not CORS, authorizes the upload.
1. POST `{"completionToken": "<token>"}` to `<APIUrl>complete`. On `202` with `{"status": "scan_pending"}`, poll every few seconds until the response changes or `completionExpiresAt` is reached (15 minutes after the initial submission). `200` means SES accepted the email. If malware is detected, the email still sends without the file and includes a note explaining why. Other unsuccessful scan results return `422` without sending an email. `409` means delivery was already claimed. The backend makes at most one SES send attempt for a submission.

When enabled, the stack uses [Malware Protection for S3 independently](https://docs.aws.amazon.com/guardduty/latest/ug/gdu-malware-protection-s3.html) for the attachment prefix only. It does not enable a GuardDuty detector or foundational data-source analysis (including CloudTrail and VPC Flow Logs). [S3 scanning and tagging charges](https://docs.aws.amazon.com/guardduty/latest/ug/pricing-malware-protection-for-s3-guardduty.html) may still apply. The backend sends only attachments marked `NO_THREATS_FOUND`; pending submission records and attachments are eligible for S3 lifecycle expiration after one day.

For existing deployments that already use attachments, set `EnableAttachments=Yes` when updating the stack to retain the upload bucket and endpoint. To turn attachments off, first empty the bucket; CloudFormation cannot delete a non-empty S3 bucket. When upgrading from presigned POST uploads, update the website's attachment client alongside the stack. In-flight submissions from the old API cannot be completed after the upgrade. Text-only submissions are unchanged.

## Deleting the stack
When you delete the stack it will probably fail to delete. Don't worry. You need to do two things after the stack fails to delete:
1. Empty the S3 bucket
1. Wait for the edge lambda to undeploy now that your cloudfront distribution had been deleted. Maybe a couple of hours.

After that, try to delete the stack again. It should delete just fine.

## File types
The `cloudFrontS3IndexHtml` lambda adds `.html` to URLs that don't end in: `.html,.css,.css.map,.js,.json,.gif,.jpg,.jpeg,.png,.svg,.ico,.woff,.ttf,.txt,.xml`. If you are getting 403 errors in your browser while navigating the site, you may need to edit [cloudFrontS3IndexHtml/index.js](src/cloudFrontS3IndexHtml/index.js) to allow the file types you are seeing errors with.