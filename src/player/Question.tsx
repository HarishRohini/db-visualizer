import type { Outcome, Question } from './state';

export function QuestionBox<Db, Step>(props: {
  question: Question<Db, Step>;
  answer: number | 'skipped' | null;
  onAnswer: (index: number) => void;
}) {
  const { question, answer, onAnswer } = props;
  return (
    <fieldset className="question">
      <legend>{question.text}</legend>
      {question.answers.map((a, i) => (
        <button key={a.text} type="button" aria-pressed={answer === i} onClick={() => onAnswer(i)}>
          {a.text}
        </button>
      ))}
    </fieldset>
  );
}

/** The right answer, and why the chosen one was not. */
export function Verdict<Db, Step>(props: {
  question: Question<Db, Step>;
  answer: number | 'skipped';
  outcome: Outcome<Db, Step>;
}) {
  const { question, answer, outcome } = props;
  const right = question.answers.find((a) => a.right(outcome));
  if (!right) return null;
  const chosen = answer === 'skipped' ? null : question.answers[answer];
  return (
    <div className="verdict-box" role="status">
      <b>{chosen === right ? 'You guessed it' : chosen ? 'Not this time' : question.text}</b>
      {chosen && chosen !== right && (
        <p>
          You said: “{chosen.text}”. {chosen.reason}
        </p>
      )}
      <p>
        {chosen !== right && `The answer: “${right.text}”. `}
        {right.reason}
      </p>
    </div>
  );
}
