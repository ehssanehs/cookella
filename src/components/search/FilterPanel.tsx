/**
 * Filter panel for `/[locale]/search`.
 *
 * A plain server-rendered GET form: every control's `name` is exactly the
 * canonical query parameter understood by `parseQueryToFilters`, so submitting
 * the form produces a shareable search URL with no client-side JavaScript.
 * Text, select and number values are pre-filled from the current URL state and
 * checkbox groups render one checkbox per selected value (`diet` / `exclude`
 * repeated parameters are merged by the parser).
 *
 * All spacing uses CSS logical properties so the panel mirrors in RTL.
 */
import type { DiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import type { SearchPageData } from '../../server/domain/search/search-page.ts';

export interface FilterPanelProps {
  data: SearchPageData;
  strings: DiscoveryStrings;
}

const fieldStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: '0.25rem',
  marginBlockEnd: '0.75rem',
} as const;

const inputStyle = {
  paddingBlock: '0.35rem',
  paddingInline: '0.5rem',
  border: '1px solid #d4d4d8',
  borderRadius: '0.375rem',
} as const;

const groupStyle = {
  border: '1px solid #e4e4e7',
  borderRadius: '0.5rem',
  paddingBlock: '0.5rem',
  paddingInline: '0.75rem',
  marginBlockEnd: '0.75rem',
} as const;

const pairStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(6rem, 1fr))',
  gap: '0.5rem',
} as const;

export function FilterPanel({ data, strings }: FilterPanelProps) {
  const { filters, filterOptions } = data;
  const defaultPageSize = 12;
  return (
    <form
      method="get"
      action={data.path}
      role="search"
      aria-label={strings['search.filtersLandmark']}
      style={{
        border: '1px solid #e4e4e7',
        borderRadius: '0.75rem',
        paddingBlock: '1rem',
        paddingInline: '1rem',
        marginBlockEnd: '1.5rem',
      }}
    >
      <h2 style={{ marginBlock: '0 0.75rem', fontSize: '1.15rem' }}>
        {strings['search.filtersHeading']}
      </h2>

      {filters.pageSize !== defaultPageSize ? (
        <input type="hidden" name="pageSize" value={filters.pageSize} />
      ) : null}

      <div style={fieldStyle}>
        <label htmlFor="search-q">{strings['search.queryLabel']}</label>
        <input
          id="search-q"
          type="search"
          name="q"
          defaultValue={filters.q}
          placeholder={strings['search.queryPlaceholder']}
          maxLength={120}
          style={inputStyle}
        />
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-ingredient">
          {strings['search.ingredientLabel']}
        </label>
        <input
          id="search-ingredient"
          type="search"
          name="ingredient"
          defaultValue={filters.ingredient}
          placeholder={strings['search.ingredientPlaceholder']}
          maxLength={120}
          style={inputStyle}
        />
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-country">{strings['search.countryLabel']}</label>
        <select
          id="search-country"
          name="country"
          defaultValue={filters.country}
          style={inputStyle}
        >
          <option value="">{strings['search.any']}</option>
          {filterOptions.countries.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-category">
          {strings['search.categoryLabel']}
        </label>
        <select
          id="search-category"
          name="category"
          defaultValue={filters.category}
          style={inputStyle}
        >
          <option value="">{strings['search.any']}</option>
          {filterOptions.categories.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-difficulty">
          {strings['search.difficultyLabel']}
        </label>
        <select
          id="search-difficulty"
          name="difficulty"
          defaultValue={filters.difficulty}
          style={inputStyle}
        >
          <option value="">{strings['search.any']}</option>
          {filterOptions.difficulties.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <fieldset style={groupStyle}>
        <legend>{strings['search.dietLabel']}</legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
          {filterOptions.diets.map((option) => (
            <label key={option.value} style={{ display: 'flex', gap: '0.35rem' }}>
              <input
                type="checkbox"
                name="diet"
                value={option.value}
                defaultChecked={option.selected}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset style={groupStyle}>
        <legend>{strings['search.excludeLabel']}</legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
          {filterOptions.allergens.map((option) => (
            <label key={option.value} style={{ display: 'flex', gap: '0.35rem' }}>
              <input
                type="checkbox"
                name="exclude"
                value={option.value}
                defaultChecked={option.selected}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset style={groupStyle}>
        <legend>{strings['search.prepTimeLabel']}</legend>
        <div style={pairStyle}>
          <input
            type="number"
            name="minPrep"
            min={0}
            inputMode="numeric"
            defaultValue={filters.minPrep ?? ''}
            aria-label={`${strings['search.prepTimeLabel']} — ${strings['search.minLabel']}`}
            placeholder={strings['search.minLabel']}
            style={inputStyle}
          />
          <input
            type="number"
            name="maxPrep"
            min={0}
            inputMode="numeric"
            defaultValue={filters.maxPrep ?? ''}
            aria-label={`${strings['search.prepTimeLabel']} — ${strings['search.maxLabel']}`}
            placeholder={strings['search.maxLabel']}
            style={inputStyle}
          />
        </div>
      </fieldset>

      <fieldset style={groupStyle}>
        <legend>{strings['search.cookTimeLabel']}</legend>
        <div style={pairStyle}>
          <input
            type="number"
            name="minCook"
            min={0}
            inputMode="numeric"
            defaultValue={filters.minCook ?? ''}
            aria-label={`${strings['search.cookTimeLabel']} — ${strings['search.minLabel']}`}
            placeholder={strings['search.minLabel']}
            style={inputStyle}
          />
          <input
            type="number"
            name="maxCook"
            min={0}
            inputMode="numeric"
            defaultValue={filters.maxCook ?? ''}
            aria-label={`${strings['search.cookTimeLabel']} — ${strings['search.maxLabel']}`}
            placeholder={strings['search.maxLabel']}
            style={inputStyle}
          />
        </div>
      </fieldset>

      <fieldset style={groupStyle}>
        <legend>{strings['search.totalTimeLabel']}</legend>
        <div style={pairStyle}>
          <input
            type="number"
            name="minTime"
            min={0}
            inputMode="numeric"
            defaultValue={filters.minTime ?? ''}
            aria-label={`${strings['search.totalTimeLabel']} — ${strings['search.minLabel']}`}
            placeholder={strings['search.minLabel']}
            style={inputStyle}
          />
          <input
            type="number"
            name="maxTime"
            min={0}
            inputMode="numeric"
            defaultValue={filters.maxTime ?? ''}
            aria-label={`${strings['search.totalTimeLabel']} — ${strings['search.maxLabel']}`}
            placeholder={strings['search.maxLabel']}
            style={inputStyle}
          />
        </div>
      </fieldset>

      <fieldset style={groupStyle}>
        <legend>{strings['search.servingsLabel']}</legend>
        <div style={pairStyle}>
          <input
            type="number"
            name="minServings"
            min={0}
            inputMode="numeric"
            defaultValue={filters.minServings ?? ''}
            aria-label={strings['search.servingsMinLabel']}
            placeholder={strings['search.servingsMinLabel']}
            style={inputStyle}
          />
          <input
            type="number"
            name="maxServings"
            min={0}
            inputMode="numeric"
            defaultValue={filters.maxServings ?? ''}
            aria-label={strings['search.servingsMaxLabel']}
            placeholder={strings['search.servingsMaxLabel']}
            style={inputStyle}
          />
        </div>
      </fieldset>

      <div style={fieldStyle}>
        <label htmlFor="search-min-rating">
          {strings['search.ratingLabel']}
        </label>
        <input
          id="search-min-rating"
          type="number"
          name="minRating"
          min={0}
          max={5}
          step={0.1}
          inputMode="decimal"
          defaultValue={filters.minRating ?? ''}
          placeholder={strings['search.any']}
          style={inputStyle}
        />
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-min-popularity">
          {strings['search.popularityLabel']}
        </label>
        <input
          id="search-min-popularity"
          type="number"
          name="minPopularity"
          min={0}
          max={100}
          inputMode="numeric"
          defaultValue={filters.minPopularity ?? ''}
          placeholder={strings['search.any']}
          style={inputStyle}
        />
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-premium">{strings['search.premiumLabel']}</label>
        <select
          id="search-premium"
          name="premium"
          defaultValue={filters.premium}
          style={inputStyle}
        >
          <option value="">{strings['search.any']}</option>
          {filterOptions.premium.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div style={fieldStyle}>
        <label htmlFor="search-sort">{strings['search.sortLabel']}</label>
        <select
          id="search-sort"
          name="sort"
          defaultValue={filters.sort}
          style={inputStyle}
        >
          {data.sortOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
        <button
          type="submit"
          style={{
            paddingBlock: '0.45rem',
            paddingInline: '0.9rem',
            border: '1px solid #18181b',
            borderRadius: '0.375rem',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          {strings['search.submit']}
        </button>
        <a href={data.path} style={{ alignSelf: 'center' }}>
          {strings['search.reset']}
        </a>
      </div>
    </form>
  );
}

export default FilterPanel;
