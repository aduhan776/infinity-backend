// Shared by the student route (routes/reports.js) and the admin "Reported"
// list (routes/adminPool.js). The same lists are checked by the table
// question_reports; the texts students see are in the frontend.
export const REPORT_REASONS = ['wrong_answer', 'unclear', 'options', 'typo', 'other'];
export const REPORT_PLACES = ['brainfeed', 'testportal', 'analysis'];
export const MAX_NOTE_CHARS = 300;

// All questions of a Test Series paper in the order the student sees them:
// question 1 of the paper is index 0. Same order as TestPortal.jsx.
export function paperQuestions(test) {
  if (Array.isArray(test?.sections) && test.sections.length > 0) {
    return test.sections.flatMap(sec => (Array.isArray(sec?.questions) ? sec.questions.map(q => ({ ...q, sectionName: sec.name })) : []));
  }
  return Array.isArray(test?.questions_list) ? test.questions_list : [];
}
