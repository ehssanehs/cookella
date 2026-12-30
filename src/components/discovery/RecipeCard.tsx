/**
 * Localized recipe card rendered inside country and region recipe lists.
 *
 * Shows only summary data from `DiscoveryRecipeCard`: localized name and
 * description, origin (country/region), category, time, servings, difficulty,
 * food rating and the free/premium marker. Every label comes from the
 * discovery dictionary. Spacing uses logical properties for RTL safety.
 */
import type { DiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import { formatDiscoveryMessage } from '../../server/domain/discovery/dictionary.ts';
import type { DiscoveryRecipeCard } from '../../server/repositories/recipe-discovery.repository.ts';
import type { LocaleCode } from '../../server/i18n/locale.ts';

export interface RecipeCardProps {
  recipe: DiscoveryRecipeCard;
  locale: LocaleCode;
  strings: DiscoveryStrings;
}

/** Maps a difficulty code to its localized label, passing unknown values through. */
export function difficultyLabel(
  difficulty: string,
  strings: DiscoveryStrings,
): string {
  if (difficulty === 'easy') return strings['difficulty.easy'];
  if (difficulty === 'medium') return strings['difficulty.medium'];
  if (difficulty === 'hard') return strings['difficulty.hard'];
  return difficulty;
}

export function RecipeCard({ recipe, locale, strings }: RecipeCardProps) {
  const href = `/${locale}/recipes/${encodeURIComponent(recipe.slug)}`;
  const metaParts: string[] = [
    formatDiscoveryMessage(strings['recipe.minutes'], {
      minutes: recipe.totalMinutes,
    }),
    formatDiscoveryMessage(strings['recipe.servings'], {
      servings: recipe.servings,
    }),
    difficultyLabel(recipe.difficulty, strings),
  ];
  if (recipe.foodRatingCount > 0) {
    metaParts.push(
      formatDiscoveryMessage(strings['recipe.rating'], {
        rating: recipe.foodRating.toFixed(1),
      }),
    );
  }
  const origin =
    recipe.region !== null
      ? `${recipe.region.name}, ${recipe.country?.name ?? ''}`.replace(/, $/, '')
      : recipe.country?.name ?? null;

  return (
    <article
      className="recipe-card"
      lang={locale}
      style={{
        border: '1px solid #e4e4e7',
        borderRadius: '0.75rem',
        paddingBlock: '1rem',
        paddingInline: '1rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.4rem',
        height: '100%',
      }}
    >
      <h3 style={{ margin: 0, fontSize: '1.15rem' }}>
        <a href={href}>{recipe.name}</a>
      </h3>
      <p style={{ margin: 0 }}>
        <span
          style={{
            fontSize: '0.75rem',
            fontWeight: 600,
            paddingBlock: '0.1rem',
            paddingInline: '0.45rem',
            borderRadius: '999px',
            border: '1px solid currentColor',
            marginInlineEnd: '0.4rem',
          }}
        >
          {recipe.isPremium ? strings['recipe.premium'] : strings['recipe.free']}
        </span>
        {origin !== null ? <span>{origin}</span> : null}
        {recipe.category !== null ? (
          <span> · {recipe.category.name}</span>
        ) : null}
      </p>
      {recipe.description !== '' ? (
        <p style={{ margin: 0 }}>{recipe.description}</p>
      ) : null}
      {recipe.culturalBackground !== null ? (
        <p style={{ margin: 0, fontSize: '0.9rem' }}>
          <strong>{strings['recipe.culturalBackground']}:</strong>{' '}
          {recipe.culturalBackground}
        </p>
      ) : null}
      <p
        style={{
          margin: 0,
          fontSize: '0.85rem',
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.5rem',
        }}
      >
        {metaParts.map((part) => (
          <span key={part}>{part}</span>
        ))}
      </p>
      <p style={{ margin: 0, fontSize: '0.9rem' }}>
        <a href={href}>{strings['recipes.viewRecipe']}</a>
      </p>
    </article>
  );
}

export default RecipeCard;
