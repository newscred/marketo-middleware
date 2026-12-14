import { v4 as uuidv4 } from 'uuid';
import { log } from '../logger.js';
import { getToken, postPublicAPI } from '../cmp.js';
import Marketo from './cli.js';
import { prepareMKTOTokenData } from './tokenMapper.js';
import { generateEmail } from './service.js';
import Accessify from '../accessify/index.js';
import {
  MARKER_STATUS,
  isStillInProgress,
  isUsablePublishingEventId,
  readPublishingEventMarker,
  recordPublishingEventProgress,
  writePublishingEventMarker,
} from './publishingEventMarker.js';

const PUBLISH_EVENT_NAME = 'asset_published';

function _getConfigFromENV() {
  return {
    PREVIEW_FOLDER_ID: process.env.PREVIEW_FOLDER_ID || 92,
    PUBLISH_FOLDER_ID: process.env.PUBLISH_FOLDER_ID || 262,
    APP_CLIENT_ID: process.env.APP_CLIENT_ID,
    APP_CLIENT_SECRET: process.env.APP_CLIENT_SECRET,
    MARKETO_CLIENT_ID: process.env.MARKETO_CLIENT_ID,
    MARKETO_CLIENT_SECRET: process.env.MARKETO_CLIENT_SECRET,
    MARKETO_BASE_URL: process.env.MARKETO_REST_URL,
  };
}

function _reportPublishingStatus(token, payload, structuredContentId, statusFields) {
  return postPublicAPI(token, payload.data.publishing_event.links.publishing_metadata, {
    data: [{
      publishing_destination_updated_at: (new Date()).toISOString(),
      asset_id: structuredContentId,
      locale: 'en',
      ...statusFields,
    }],
  });
}

function _reportPublished(token, payload, structuredContentId, publicURL) {
  return _reportPublishingStatus(token, payload, structuredContentId, {
    status: 'published',
    status_message: 'Successfully published to Marketo',
    public_url: publicURL,
  });
}

export async function publishMarketo(req, res) {
  const payload = req.body;
  // Content updates and unpublishing are delivered to this endpoint as well, and are
  // acknowledged without touching Marketo. Otherwise each would run the publish flow and
  // clone a new program. As a defensive default, a payload without an event name is
  // treated as a publish.
  if (payload.event_name && payload.event_name !== PUBLISH_EVENT_NAME) {
    log().info({
      eventName: payload.event_name,
      publishingEventId: payload.data?.publishing_event?.id,
    }, 'ignoring publishing webhook event that is not a publish');
    return res.status(200).json({message: `ignored ${payload.event_name} event`});
  }
  const structuredContent = payload.data.assets.structured_contents[0];
  const contentTypeName = structuredContent.content_body.content_type.name;
  const orgId = payload.data.organization.id;
  // get app token for open api calls
  
  const configFromEnv = _getConfigFromENV();
  const token = await getToken(configFromEnv.APP_CLIENT_ID, configFromEnv.APP_CLIENT_SECRET);

  const accessify = new Accessify(token);
  const contentTypeMapping = await accessify.getContentTypeMapping();
  if (!contentTypeMapping.hasOwnProperty(contentTypeName)) {
    log().error({
      contentTypeName,
      availableTypes: Object.keys(contentTypeMapping)
    }, 'rejecting publishing for non supported content type');
    return res.status(200).json({message: 'not publishing since the contentType did not match'});
  }
  const contentType = contentTypeMapping[contentTypeName];

  const structuredContentId = structuredContent.id;
  const receivedPublishingEventId = payload.data.publishing_event.id;
  const publishingEventId = isUsablePublishingEventId(receivedPublishingEventId) ? receivedPublishingEventId : null;
  // Set once a Marketo program exists for this event, cloned by this delivery or an earlier one.
  let programId;

  if (publishingEventId) {
    const marker = await readPublishingEventMarker(accessify, publishingEventId);
    if (marker?.status === MARKER_STATUS.DONE) {
      log().info({publishingEventId}, 'publishing event already handled, skipping repeated delivery');
      return res.status(200).json({message: 'publishing event already handled'});
    }
    if (isStillInProgress(marker)) {
      // Answered with 200, so the sender stops retrying. The earlier delivery reports the
      // outcome to CMP.
      log().info({publishingEventId}, 'publishing event is being handled by an earlier delivery, skipping');
      return res.status(200).json({message: 'publishing event is already being handled'});
    }
    if (marker?.status === MARKER_STATUS.CREATED) {
      log().info({publishingEventId}, 'program already created for this publishing event, reporting it to CMP');
      await _reportPublished(token, payload, structuredContentId, marker.publicUrl);
      await recordPublishingEventProgress(accessify, publishingEventId, MARKER_STATUS.DONE, {publicUrl: marker.publicUrl});
      return res.status(200).json({success: true});
    }
    // The claim uses the throwing writer, not recordPublishingEventProgress. Otherwise a
    // delivery that could not record its claim would carry on unguarded, and a retry
    // arriving meanwhile would clone a second program.
    programId = marker?.programId;
    await writePublishingEventMarker(accessify, publishingEventId, MARKER_STATUS.IN_PROGRESS, {programId});
  } else {
    log().warn({receivedPublishingEventId}, 'publishing payload has no usable publishing event id, repeated deliveries cannot be detected');
  }

  log().info('publishing marketo');
  let previewURL;
  // Everything that can throw between the claim and the program existing belongs inside
  // this try. Otherwise a failure would leave the claim in progress, and repeated
  // deliveries would be skipped while CMP never hears about the failure.
  try {
    const configFromAccessify = await accessify.getConfig();
    const config = {
      ...configFromEnv,
      ...configFromAccessify
    };
    const fieldsWithLocal = structuredContent.content_body.latest_fields_version.fields;
    const mktoTokens = await prepareMKTOTokenData(fieldsWithLocal, contentType.mapping, token);
    log().info('prepared MKTO token data');

    const marketo = new Marketo(
      config.MARKETO_BASE_URL,
      config.MARKETO_CLIENT_ID,
      config.MARKETO_CLIENT_SECRET,
      contentType.programId,
      orgId,
      config.PUBLISH_FOLDER_ID,
      token,
    );
    log().info({
      baseURL: config.MARKETO_BASE_URL,
      programID: contentType.programId,
      orgId,
      toFolderID: config.PUBLISH_FOLDER_ID
    }, 'marketo cli initiated');
    await marketo.initialize();

    // generate marketo email
    ({ previewURL } = await generateEmail(marketo, mktoTokens, `${structuredContent.title}-${(new Date()).toISOString()}`, {
      existingProgramId: programId,
      onProgramCloned: async (clonedProgram) => {
        programId = clonedProgram.id;
        await recordPublishingEventProgress(accessify, publishingEventId, MARKER_STATUS.IN_PROGRESS, {programId});
      },
    }));
    log().info({url: previewURL}, 'preview generated');
  } catch (err) {
    /*
    Report the failure back to CMP so the reason is visible in the Publishing tab.
    Otherwise the author sees only the generic webhook error, and the underlying
    error message is lost.
    */
    log().error({err}, 'marketo publishing failed, reporting failed status to CMP');
    await recordPublishingEventProgress(accessify, publishingEventId, MARKER_STATUS.FAILED, {programId});
    try {
      await _reportPublishingStatus(token, payload, structuredContentId, {
        status: 'failed',
        status_message: String(err.message).slice(0, 500),
      });
    } catch (reportErr) {
      // Never let the reporting failure mask the Marketo error that caused it.
      log().error({err: reportErr}, 'failed to report publishing failure to CMP');
    }
    throw err;
  }

  await recordPublishingEventProgress(accessify, publishingEventId, MARKER_STATUS.CREATED, {publicUrl: previewURL});
  await _reportPublished(token, payload, structuredContentId, previewURL);
  await recordPublishingEventProgress(accessify, publishingEventId, MARKER_STATUS.DONE, {publicUrl: previewURL});
  log().info('publishing completed');
  return res.status(200).json({success: true});
};

export async function generatePreview(req, res) {
  const payload = req.body;
  const fieldsWithLocal = payload.data.assets?.structured_contents[0]?.content_body.fields_version.fields;
  log().info('Generating preview');
  const contentTypeName = payload.data.assets?.structured_contents[0].content_body.content_type.name;
  const orgId = payload.data.organization.id;

  const configFromEnv =  _getConfigFromENV();

  // get app token for open api calls
  const token = await getToken(configFromEnv.APP_CLIENT_ID, configFromEnv.APP_CLIENT_SECRET);
  log().info('generated Token');

  const accessify = new Accessify(token);
  const contentTypeMapping = await accessify.getContentTypeMapping();
  if (!contentTypeMapping.hasOwnProperty(contentTypeName)) {
    log().error({
      contentTypeName,
      availableTypes: Object.keys(contentTypeMapping)
    }, 'rejecting preview for non supported content type');
    return res.status(200).json({
      message: 'not generating the preview since the contentType did not match'
    });
  }
  const contentType = contentTypeMapping[contentTypeName];
  // get config data from accessify
  const configFromAccessify = await accessify.getConfig();
  const config = {
    ...configFromEnv,
    ...configFromAccessify,
  };

  const hash = payload.data.assets?.structured_contents[0]?.content_body.fields_version.content_hash;
  // acknowledge the preview request
  await postPublicAPI(token, payload.data.links.acknowledge, {
    acknowledged_by: "mkto-middleware",
    content_hash: hash,
  });
  log().info({url: payload.data.links.acknowledge}, 'preview acknowledged');

  // prepare mkto token data
  const mktoTokens = await prepareMKTOTokenData(fieldsWithLocal, contentType.mapping, token);
  log().debug({mktoTokens}, 'prepared MKTO token data');

  // initialize marketo cli
  const marketo = new Marketo(
    config.MARKETO_BASE_URL,
    config.MARKETO_CLIENT_ID,
    config.MARKETO_CLIENT_SECRET,
    contentType.programId,
    orgId,
    config.PREVIEW_FOLDER_ID,
    token
  );
  log().info({
    baseURL: config.MARKETO_BASE_URL,
    programID: contentType.programId,
    orgId,
    toFolderID: config.PREVIEW_FOLDER_ID
  }, 'marketo cli initiated');

  await marketo.initialize();

  // generate marketo email
  const {clonedProgram, previewURL} = await generateEmail(marketo, mktoTokens);
  log().info({url: previewURL}, 'preview generated');

  /*
  Best-effort cleanup. Deliberately not awaited so a slow delete does not hold up the
  preview response, but the rejection must be handled here: an unhandled rejection is
  fatal (see the process handler in logger.js) and would take the container down.
  */
  marketo.deleteProgram(clonedProgram.id)
    .then(() => log().info('deleted temp program'))
    .catch(err => log().warn({err, programId: clonedProgram.id}, 'failed to delete temp program'));

  // send complete api call to the openapi
  await postPublicAPI(token, payload.data.links.complete, {
    keyedPreviews: {
      [`marketo-email-${uuidv4()}`]: previewURL
    },
  });
  log().info('preview completed');
  return res.status(200).json({success: true});
};
