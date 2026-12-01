/**
 * TrackingStatus.COMPLETED. Not imported from the entity: this file is also
 * used by code that loads before the (mutually importing) entity files.
 */
const COMPLETED = 'completed';

export interface RequiredCoursesCompletionSummary {
  completedCourses: number;
  skippedCourses: number;
  allRequiredCoursesCompleted: boolean;
}

/**
 * Shared rule for "are all required courses in a set completed". Used by the
 * pathway-completion gate (TrackingService.getPathwayCompletionStatus), the
 * completion popup flag (AspireLeaderService.getAggregatedCourses) and the
 * DevRev sync (alp_enrollment.required_modules_complete), so they can never
 * disagree.
 *
 * - A COMPLETED track counts as completed.
 * - A track with noOfLessons = 0 (no published lesson with considerForPassing = true)
 *   can never reach COMPLETED, so it is skipped.
 * - A course with no track at all still blocks completion.
 * - At least one course must be completed, so a set of only skipped courses is not complete.
 */
export function requiredCoursesCompletionSummary(
  tracks: Array<{ status: string; noOfLessons: number }>,
  totalCourses: number,
): RequiredCoursesCompletionSummary {
  let completedCourses = 0;
  let skippedCourses = 0;
  for (const track of tracks) {
    if (track.status === COMPLETED) {
      completedCourses++;
    } else if (track.noOfLessons <= 0) {
      skippedCourses++;
    }
  }

  return {
    completedCourses,
    skippedCourses,
    allRequiredCoursesCompleted:
      totalCourses > 0 &&
      completedCourses > 0 &&
      completedCourses + skippedCourses >= totalCourses,
  };
}
