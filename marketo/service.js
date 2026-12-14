import { log } from '../logger.js';

async function createEmail(marketo, mktoTokens, programTitle, { existingProgramId, onProgramCloned } = {}) {
  let clonedProgram;
  if (existingProgramId) {
    clonedProgram = { id: existingProgramId };
    log().info({ programId: existingProgramId }, 'reusing program cloned by an earlier attempt');
  } else {
    clonedProgram = await marketo.cloneProgram(
      programTitle || `preview-email-${Date.now()}`
    );
    log().info('program cloned');
    await onProgramCloned?.(clonedProgram);
  }

  // fetch cloned email object
  const email = await marketo.getEmailFromProgram(clonedProgram.id);
  log().info('email retrieved');

  // upsert token data
  await marketo.bulkUpsertTokenData(clonedProgram.id, mktoTokens);
  log().info('tokens writing complete to marketo');
  return { clonedProgram, email };
}

/*
With existingProgramId, the email in that program is filled in, and no program is cloned.
Otherwise a program is cloned, and onProgramCloned is awaited right after the clone,
before any later step can fail, so the caller can record the program.
*/
export async function generateEmail(marketo, mktoTokens, programTitle, programOptions) {
  const { clonedProgram, email } = await createEmail(marketo, mktoTokens, programTitle, programOptions);
  log().info('email created');

  const previewURL = await marketo.getEmailPreviewURL(email.id);

  return {clonedProgram, previewURL};
};
