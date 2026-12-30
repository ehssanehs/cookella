'use client';

/**
 * Recipe IngredientList composite (PRD section 4.2): servings stepper,
 * metric/imperial toggle, scaled quantities, fraction rendering and localized
 * unit labels.
 *
 * All state transitions go through the pure `ingredientListReducer`, which
 * consumes the pure conversion module and the bilingual dictionary. This
 * component contains no database, filesystem or network access; it only
 * renders the derived `state.lines` and dispatches actions typed in
 * `src/server/domain/recipes/ingredient-list.ts`.
 *
 * Accessibility: every control is a native `<button type="button">` with a
 * localized accessible name, the servings output announces changes through
 * `aria-live`, the unit toggle exposes `aria-pressed`, and every ingredient
 * line is an `<li>` carrying an `aria-label` and a numeric `data-quantity`
 * attribute. Layout uses CSS logical properties only so Persian (`dir="rtl"`)
 * mirrors correctly.
 */
import { useReducer } from 'react';

import { formatQuantity } from '../../server/domain/units/conversion.ts';
import {
  canDecreaseServings,
  canIncreaseServings,
  createIngredientListState,
  ingredientListReducer,
  type IngredientListSource,
  type IngredientListState,
  type MeasurementSystem,
} from '../../server/domain/recipes/ingredient-list.ts';
import {
  formatIngredientListMessage,
  getIngredientListStrings,
} from '../../server/domain/recipes/ingredient-list-strings.ts';

export interface IngredientListProps {
  /** Recipe ingredients at their base quantities. */
  readonly ingredients: readonly IngredientListSource[];
  /** Serving count the recipe quantities are written for. */
  readonly baseServings: number;
  /** Active locale (`en` or `fa`); unknown values fall back to English. */
  readonly locale?: string;
  /** Initial servings; defaults to `baseServings`. */
  readonly servings?: number;
  /** Initial measurement system; defaults to the recipe's first measured unit. */
  readonly unitSystem?: MeasurementSystem;
}

function initIngredientList(props: IngredientListProps): IngredientListState {
  return createIngredientListState({
    ingredients: props.ingredients,
    baseServings: props.baseServings,
    locale: props.locale,
    servings: props.servings,
    unitSystem: props.unitSystem,
  });
}

export function IngredientList(props: IngredientListProps) {
  const [state, dispatch] = useReducer(
    ingredientListReducer,
    props,
    initIngredientList,
  );

  const strings = getIngredientListStrings(state.locale);
  const servingsDisplay = formatQuantity(state.servings, state.locale);
  const atMin = !canDecreaseServings(state);
  const atMax = !canIncreaseServings(state);
  const metricActive = state.unitSystem === 'metric';
  const imperialActive = state.unitSystem === 'imperial';

  return (
    <section
      className="ingredient-list"
      dir={state.direction}
      lang={state.locale}
      data-ingredient-list="true"
      data-locale={state.locale}
      data-unit-system={state.unitSystem}
      data-servings={state.servings}
      data-base-servings={state.baseServings}
      aria-labelledby="ingredient-list-heading"
    >
      <h2 id="ingredient-list-heading" className="ingredient-list__heading">
        {strings.heading}
      </h2>

      <div
        className="ingredient-list__controls"
        role="group"
        aria-label={strings.controlsLabel}
      >
        <div
          className="ingredient-list__stepper"
          role="group"
          aria-label={strings.servingsLabel}
        >
          <button
            type="button"
            className="ingredient-list__button ingredient-list__step-button"
            data-action="decrease-servings"
            aria-label={strings.decreaseServings}
            disabled={atMin}
            aria-disabled={atMin ? 'true' : undefined}
            onClick={() => dispatch({ type: 'DECREMENT_SERVINGS' })}
          >
            −
          </button>
          <output
            className="ingredient-list__servings"
            aria-live="polite"
            aria-label={strings.servingsLabel}
            data-servings={state.servings}
          >
            {formatIngredientListMessage(strings.servingsValue, {
              count: servingsDisplay,
            })}
          </output>
          <button
            type="button"
            className="ingredient-list__button ingredient-list__step-button"
            data-action="increase-servings"
            aria-label={strings.increaseServings}
            disabled={atMax}
            aria-disabled={atMax ? 'true' : undefined}
            onClick={() => dispatch({ type: 'INCREMENT_SERVINGS' })}
          >
            +
          </button>
        </div>

        <div
          className="ingredient-list__unit-toggle"
          role="group"
          aria-label={strings.unitSystemLabel}
        >
          <button
            type="button"
            className={`ingredient-list__button ingredient-list__unit-button${metricActive ? ' is-active' : ''}`}
            data-action="set-unit-system"
            data-unit-system="metric"
            aria-pressed={metricActive}
            aria-label={strings.unitSystemMetricLabel}
            onClick={() =>
              dispatch({ type: 'SET_UNIT_SYSTEM', unitSystem: 'metric' })
            }
          >
            {strings.unitSystemMetric}
          </button>
          <button
            type="button"
            className={`ingredient-list__button ingredient-list__unit-button${imperialActive ? ' is-active' : ''}`}
            data-action="set-unit-system"
            data-unit-system="imperial"
            aria-pressed={imperialActive}
            aria-label={strings.unitSystemImperialLabel}
            onClick={() =>
              dispatch({ type: 'SET_UNIT_SYSTEM', unitSystem: 'imperial' })
            }
          >
            {strings.unitSystemImperial}
          </button>
        </div>
      </div>

      {state.lines.length === 0 ? (
        <p className="ingredient-list__empty">{strings.noIngredients}</p>
      ) : (
        <ul
          className="ingredient-list__items"
          aria-label={strings.listLabel}
        >
          {state.lines.map((line) => (
            <li
              key={line.id}
              className="ingredient-list__item"
              data-ingredient-id={line.id}
              data-quantity={line.quantityAttribute}
              data-unit={line.unit}
              data-convertible={line.convertible ? 'true' : 'false'}
              data-count-based={line.countBased ? 'true' : 'false'}
              data-unmeasured={line.unmeasured ? 'true' : 'false'}
              aria-label={line.accessibleLabel}
            >
              <span className="ingredient-list__name">{line.name}</span>
              {line.unmeasured ? (
                <span className="ingredient-list__quantity ingredient-list__quantity--to-taste">
                  {strings.toTaste}
                </span>
              ) : (
                <>
                  <span
                    className="ingredient-list__quantity"
                    data-display-quantity={line.displayQuantity}
                  >
                    {line.displayQuantity}
                  </span>
                  {line.unitLabel !== '' ? (
                    <span
                      className="ingredient-list__unit"
                      data-unit-label="true"
                    >
                      {line.unitLabel}
                    </span>
                  ) : null}
                </>
              )}
              {line.optional ? (
                <span className="ingredient-list__optional">
                  ({strings.optional})
                </span>
              ) : null}
              {line.note !== null ? (
                <span className="ingredient-list__note">{line.note}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default IngredientList;
