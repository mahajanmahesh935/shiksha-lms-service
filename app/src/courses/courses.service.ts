import {
  Injectable,
  NotFoundException,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  FindOptionsWhere,
  Not,
  Equal,
  ILike,
  Raw,
  IsNull,
  In,
} from 'typeorm';
import { Course, CourseStatus } from './entities/course.entity';
import { Module, ModuleStatus } from '../modules/entities/module.entity';
import {
  Lesson,
  LessonStatus,
  LessonFormat,
  AttemptsGradeMethod,
} from '../lessons/entities/lesson.entity';
import {
  CourseTrack,
  TrackingStatus,
} from '../tracking/entities/course-track.entity';
import { LessonTrack } from '../tracking/entities/lesson-track.entity';
import { ModuleTrack } from '../tracking/entities/module-track.entity';
import { Media } from '../media/entities/media.entity';
import { AssociatedFile } from '../media/entities/associated-file.entity';
import {
  UserEnrollment,
  EnrollmentStatus,
} from '../enrollments/entities/user-enrollment.entity';
import { RESPONSE_MESSAGES } from '../common/constants/response-messages.constant';
import { HelperUtil } from '../common/utils/helper.util';
import { CreateCourseDto } from './dto/create-course.dto';
import {
  CourseContextType,
  SearchCourseDto,
  SearchCourseResponseDto,
  SortBy,
  SortOrder,
} from './dto/search-course.dto';
import {
  CacheService,
  CourseHierarchy,
  StaticModuleHierarchy,
  StaticLessonHierarchy,
} from '../cache/cache.service';
import {
  CourseStructureDto,
  BulkCourseOrderDto,
} from '../courses/dto/course-structure.dto';
import { CacheConfigService } from '../cache/cache-config.service';
import { ModulesService } from 'src/modules/modules.service';
import { OrderingService } from '../common/services/ordering.service';
import { DevRevSyncQueue } from '../devrev-sync/devrev-sync.queue';

@Injectable()
export class CoursesService {
  private readonly logger = new Logger(CoursesService.name);

  constructor(
    @InjectRepository(Course)
    private readonly courseRepository: Repository<Course>,
    @InjectRepository(Module)
    private readonly moduleRepository: Repository<Module>,
    @InjectRepository(Lesson)
    private readonly lessonRepository: Repository<Lesson>,
    @InjectRepository(CourseTrack)
    private readonly courseTrackRepository: Repository<CourseTrack>,
    @InjectRepository(LessonTrack)
    private readonly lessonTrackRepository: Repository<LessonTrack>,
    @InjectRepository(ModuleTrack)
    private readonly moduleTrackRepository: Repository<ModuleTrack>,
    @InjectRepository(Media)
    private readonly mediaRepository: Repository<Media>,
    @InjectRepository(AssociatedFile)
    private readonly associatedFileRepository: Repository<AssociatedFile>,
    @InjectRepository(UserEnrollment)
    private readonly userEnrollmentRepository: Repository<UserEnrollment>,
    private readonly cacheService: CacheService,
    private readonly cacheConfig: CacheConfigService,
    private readonly modulesService: ModulesService,
    private readonly orderingService: OrderingService,
    private readonly configService: ConfigService,
    @Optional() private readonly devRevSyncQueue?: DevRevSyncQueue,
  ) {}

  /**
   * Create a new course
   */
  async create(
    createCourseDto: CreateCourseDto,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<Course> {
    this.logger.log(`Creating course: ${JSON.stringify(createCourseDto)}`);

    // Generate a simple alias from the title if none provided
    if (!createCourseDto.alias) {
      createCourseDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
        createCourseDto.title,
        this.courseRepository,
        tenantId,
        organisationId,
      );
    } else {
      // Check if the alias already exists
      const existingCourse = await this.courseRepository.findOne({
        where: {
          alias: createCourseDto.alias,
          tenantId,
          ...(organisationId && { organisationId }),
          status: Not(CourseStatus.ARCHIVED),
        } as FindOptionsWhere<Course>,
      });

      if (existingCourse) {
        const originalAlias = createCourseDto.alias;
        createCourseDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
          originalAlias,
          this.courseRepository,
          tenantId,
          organisationId,
        );
        this.logger.log(
          `Alias '${originalAlias}' already exists. Generated new alias: ${createCourseDto.alias}`,
        );
      }
    }

    // Get the next ordering number for the course
    const nextOrdering = await this.orderingService.getNextCourseOrder(
      tenantId,
      organisationId,
    );

    // Create courseData with only fields that exist in the entity
    const courseData = {
      title: createCourseDto.title,
      alias: createCourseDto.alias,
      description: createCourseDto.description,
      shortDescription: createCourseDto.shortDescription,
      image: createCourseDto.image,
      startDatetime: createCourseDto.startDatetime,
      endDatetime: createCourseDto.endDatetime,
      status: createCourseDto.status || CourseStatus.PUBLISHED,
      params: createCourseDto.params || {},
      pricing: createCourseDto.pricing || undefined,
      featured:
        createCourseDto.featured !== undefined
          ? createCourseDto.featured
          : false,
      free: createCourseDto.free !== undefined ? createCourseDto.free : false,
      adminApproval:
        createCourseDto.adminApproval !== undefined
          ? createCourseDto.adminApproval
          : false,
      autoEnroll:
        createCourseDto.autoEnroll !== undefined
          ? createCourseDto.autoEnroll
          : false,
      certificateTerm: createCourseDto.certificateTerm
        ? { term: createCourseDto.certificateTerm }
        : undefined,
      rewardType: createCourseDto.rewardType,
      templateId: createCourseDto.templateId,
      prerequisites: createCourseDto.prerequisites,
      certificateGenDateTime:
        createCourseDto.certificateGenDateTime || undefined,
      certificateIssueDateTime:
        createCourseDto.certificateIssueDateTime || undefined,
      ordering: nextOrdering,
      tenantId,
      organisationId,
      createdBy: userId,
      updatedBy: userId,
    };

    const course = this.courseRepository.create(courseData);
    const savedCourse = await this.courseRepository.save(course);
    const result = Array.isArray(savedCourse) ? savedCourse[0] : savedCourse;

    // Cache the new course and invalidate related caches
    await Promise.all([
      this.cacheService.setCourse(result),
      this.cacheService.invalidateCourse(
        result.courseId,
        tenantId,
        organisationId,
      ),
      // Invalidate course enrollment cache when course is created
      this.cacheService.invalidateCourseEnrollments(
        result.courseId,
        tenantId,
        organisationId,
      ),
    ]);

    this.devRevSyncQueue?.enqueueCourse(result.courseId); // DevRev: aspire_course

    return result;
  }

  /**
   * Search courses with filters and keyword search
   */
  async search(
    filters: SearchCourseDto,
    tenantId: string,
    organisationId: string,
  ): Promise<SearchCourseResponseDto> {
    // Validate and sanitize inputs
    const offset = Math.max(0, filters.offset || 0);
    const limit = Math.min(100, Math.max(1, filters.limit || 10));
    const sortBy = filters.sortBy || SortBy.ORDERING;
    // Ensure orderBy is properly converted to string for TypeORM
    const orderByValue = filters.orderBy
      ? typeof filters.orderBy === 'string'
        ? filters.orderBy.toUpperCase()
        : filters.orderBy
      : SortOrder.DESC;
    const orderBy =
      orderByValue === 'ASC' || orderByValue === SortOrder.ASC
        ? ('ASC' as const)
        : ('DESC' as const);

    // Generate consistent cache key
    const cacheKey = this.cacheConfig.getCourseSearchKey(
      tenantId,
      organisationId,
      filters,
      offset,
      limit,
    );

    // Check cache
    const cachedResult =
      await this.cacheService.get<SearchCourseResponseDto>(cacheKey);
    if (cachedResult) {
      return cachedResult;
    }

    // Build base where clause
    const whereClause: any = {
      tenantId,
      organisationId,
      status: filters?.status || Not(CourseStatus.ARCHIVED),
    };

    // Apply filters
    this.applyFilters(filters, whereClause);

    // Build order clause - TypeORM expects 'ASC' or 'DESC' as string literals
    const orderClause: any = {};
    orderClause[sortBy] = orderBy;

    // OPTIMIZED: Use findAndCount but we'll optimize enrichCoursesWithCounts separately
    // Note: Using findAndCount to maintain compatibility with buildSearchConditions OR logic
    // Column selection optimization can be added later if needed for this endpoint
    const [courses, total] = await this.courseRepository.findAndCount({
      where: this.buildSearchConditions(filters, whereClause),
      order: orderClause,
      take: limit,
      skip: offset,
    });

    // Batch fetch module and enrollment counts
    const coursesWithCounts = await this.enrichCoursesWithCounts(
      courses,
      tenantId,
    );

    const result: SearchCourseResponseDto = {
      courses: coursesWithCounts,
      totalElements: total,
      offset,
      limit,
    };

    // Cache result
    await this.cacheService.set(cacheKey, result, this.cacheConfig.COURSE_TTL);

    return result;
  }

  private applyFilters(filters: any, whereClause: any): void {
    // Note: Cohort and Pathway filters are handled in QueryBuilder (when present)
    // because TypeORM's findAndCount doesn't support JSONB nested properties
    if (filters?.cohortId) {
      whereClause.params = {
        ...(whereClause.params || {}),
        cohortId: filters.cohortId,
      };
    }
    if (filters?.pathwayId) {
      whereClause.params = {
        ...(whereClause.params || {}),
        pathwayId: filters.pathwayId,
      };
    }
    // Only cohort courses or only pathway courses, when no specific ID is given
    if (!filters?.cohortId && !filters?.pathwayId && filters?.contextType) {
      const key =
        filters.contextType === CourseContextType.PATHWAY
          ? 'pathwayId'
          : 'cohortId';
      whereClause.params = Raw(
        (alias) => `${alias} ->> '${key}' IS NOT NULL AND ${alias} ->> '${key}' <> ''`,
      );
    }
    // Boolean filters
    const booleanFilters = ['featured', 'free'];
    booleanFilters.forEach((filter) => {
      if (filters?.[filter] !== undefined) {
        whereClause[filter] = filters[filter];
      }
    });

    // Creator filter
    if (filters?.createdBy) {
      whereClause.createdBy = filters.createdBy;
    }

    // Date range filters
    this.applyDateFilters(filters, whereClause);
  }

  private applyDateFilters(filters: any, whereClause: any): void {
    // Start date range
    if (filters?.startDateFrom || filters?.startDateTo) {
      whereClause.startDatetime = whereClause.startDatetime || {};
      if (filters.startDateFrom) {
        whereClause.startDatetime.gte = filters.startDateFrom;
      }
      if (filters.startDateTo) {
        whereClause.startDatetime.lte = filters.startDateTo;
      }
    }

    // End date range
    if (filters?.endDateFrom || filters?.endDateTo) {
      whereClause.endDatetime = whereClause.endDatetime || {};
      if (filters.endDateFrom) {
        whereClause.endDatetime.gte = filters.endDateFrom;
      }
      if (filters.endDateTo) {
        whereClause.endDatetime.lte = filters.endDateTo;
      }
    }
  }

  private buildSearchConditions(filters: any, baseWhere: any): any[] | any {
    if (!filters?.query) return baseWhere;

    return [
      { title: ILike(`%${filters.query}%`), ...baseWhere },
      { description: ILike(`%${filters.query}%`), ...baseWhere },
      { shortDescription: ILike(`%${filters.query}%`), ...baseWhere },
    ];
  }

  private async enrichCoursesWithCounts(
    courses: Course[],
    tenantId: string,
  ): Promise<Course[]> {
    if (courses.length === 0) return [];

    const courseIds = courses.map((c) => c.courseId);

    // OPTIMIZED: Batch load all module counts in a single query instead of N queries
    const moduleCounts = await this.moduleRepository
      .createQueryBuilder('module')
      .select('module.courseId', 'courseId')
      .addSelect('COUNT(*)', 'count')
      .where('module.courseId IN (:...courseIds)', { courseIds })
      .andWhere('module.tenantId = :tenantId', { tenantId })
      .andWhere('module.status != :archivedStatus', {
        archivedStatus: ModuleStatus.ARCHIVED,
      })
      .groupBy('module.courseId')
      .getRawMany();

    // OPTIMIZED: Batch load all enrollment counts in a single query instead of N queries
    const enrollmentCounts = await this.userEnrollmentRepository
      .createQueryBuilder('enrollment')
      .select('enrollment.courseId', 'courseId')
      .addSelect('COUNT(*)', 'count')
      .where('enrollment.courseId IN (:...courseIds)', { courseIds })
      .andWhere('enrollment.tenantId = :tenantId', { tenantId })
      .andWhere('enrollment.status = :publishedStatus', {
        publishedStatus: EnrollmentStatus.PUBLISHED,
      })
      .groupBy('enrollment.courseId')
      .getRawMany();

    const moduleCountMap = new Map(
      moduleCounts.map((mc) => [mc.courseId, Number.parseInt(mc.count, 10)]),
    );

    const enrollmentCountMap = new Map(
      enrollmentCounts.map((ec) => [
        ec.courseId,
        Number.parseInt(ec.count, 10),
      ]),
    );

    return courses.map((course) => ({
      ...course,
      moduleCount: moduleCountMap.get(course.courseId) || 0,
      enrolledUsersCount: enrollmentCountMap.get(course.courseId) || 0,
    }));
  }

  /**
   * Find one course by ID
   * @param courseId The course ID to find
   * @param tenantId The tenant ID for data isolation
   * @param organisationId The organization ID for data isolation
   * @returns The found course
   */
  async findOne(
    courseId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<Course> {
    // Standardized cache handling for findOne
    const cachedCourse = await this.cacheService.getCourse(
      courseId,
      tenantId,
      organisationId,
    );
    if (cachedCourse) {
      return cachedCourse;
    }

    const whereClause: FindOptionsWhere<Course> = { courseId };

    // Apply tenant and organization filters if provided
    if (tenantId) {
      whereClause.tenantId = tenantId;
    }

    if (organisationId) {
      whereClause.organisationId = organisationId;
    }

    const course = await this.courseRepository.findOne({
      where: whereClause,
    });

    if (!course) {
      throw new NotFoundException(RESPONSE_MESSAGES.ERROR.COURSE_NOT_FOUND);
    }

    // Cache the course
    await this.cacheService.setCourse(course);
    return course;
  }

  /**
   * Find course hierarchy (with modules and lessons)
   * @param courseId The course ID to find
   * @param tenantId The tenant ID for data isolation
   * @param organisationId The organization ID for data isolation
   */
  async findCourseHierarchy(
    courseId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<any> {
    // Check cache first
    const cacheKey = this.cacheConfig.getCourseHierarchyKey(
      courseId,
      tenantId,
      organisationId,
    );
    const cachedHierarchy = await this.cacheService.get<any>(cacheKey);
    if (cachedHierarchy) {
      return cachedHierarchy;
    }

    // If not in cache, get from database
    const course = await this.findOne(courseId, tenantId, organisationId);

    // For data isolation, ensure we filter modules by tenantId as well
    const moduleWhereClause: any = {
      courseId,
      parentId: IsNull(),
      tenantId,
      organisationId,
      status: Not(ModuleStatus.ARCHIVED as any),
    };

    // Fetch all modules related to this course with proper isolation
    const modules = await this.moduleRepository.find({
      where: moduleWhereClause,
      order: { ordering: 'ASC' },
    });

    // For each module, fetch sub-modules and lessons
    const enrichedModules = await Promise.all(
      modules.map(async (module) => {
        // Fetch all lessons for this module
        const moduleLessons = await this.lessonRepository.find({
          where: {
            moduleId: module.moduleId,
            status: Not(LessonStatus.ARCHIVED),
            ...(tenantId && { tenantId }),
            ...(organisationId && { organisationId }),
          },
          relations: ['media', 'associatedFiles.media', 'associatedLesson'],
          order: { ordering: 'ASC' },
        });

        // Fetch all submodules for this module
        const submodules = await this.moduleRepository.find({
          where: {
            parentId: module.moduleId,
            status: Not(ModuleStatus.ARCHIVED as any),
            ...(tenantId && { tenantId }),
            ...(organisationId && { organisationId }),
          },
          order: { ordering: 'ASC' },
        });

        const enrichedSubmodules = await Promise.all(
          submodules.map(async (submodule) => {
            const submoduleLessons = await this.lessonRepository.find({
              where: {
                moduleId: submodule.moduleId,
                status: Not(LessonStatus.ARCHIVED),
                ...(tenantId && { tenantId }),
                ...(organisationId && { organisationId }),
              },
              relations: ['media'],
              order: { ordering: 'ASC' },
            });

            return {
              ...submodule,
              lessons: submoduleLessons,
            };
          }),
        );

        return {
          ...module,
          lessons: moduleLessons,
          submodules: enrichedSubmodules,
        };
      }),
    );

    const result = {
      ...course,
      modules: enrichedModules,
    };

    await this.cacheService.set(cacheKey, result, this.cacheConfig.COURSE_TTL);

    return result;
  }

  /**
   * Extract static hierarchy from lesson data (excluding tracking)
   *
   * This helper extracts ONLY static/shared lesson structure - NO user-specific tracking data.
   * Why tracking is excluded:
   * - Tracking data (progress, status, timeSpent) is user-specific and changes frequently
   * - Each user has different progress, so it must never be cached
   *
   * IMPORTANT: This extracts ALL static fields to ensure response structure matches DB exactly.
   *
   * @param lesson Lesson entity with relations
   * @returns Static lesson hierarchy without tracking data
   */
  private extractStaticLessonHierarchy(lesson: any): StaticLessonHierarchy {
    const staticLesson: StaticLessonHierarchy = {
      lessonId: lesson.lessonId,
      parentId: lesson.parentId,
      tenantId: lesson.tenantId,
      organisationId: lesson.organisationId,
      title: lesson.title,
      alias: lesson.alias,
      status: lesson.status,
      description: lesson.description,
      image: lesson.image,
      startDatetime: lesson.startDatetime,
      endDatetime: lesson.endDatetime,
      storage: lesson.storage,
      noOfAttempts: lesson.noOfAttempts,
      attemptsGrade: lesson.attemptsGrade,
      allowResubmission: lesson.allowResubmission,
      format: lesson.format,
      subFormat: lesson.subFormat,
      mediaId: lesson.mediaId,
      media: lesson.media, // Include media relation object (static)
      prerequisites: lesson.prerequisites,
      idealTime: lesson.idealTime,
      resume: lesson.resume,
      totalMarks: lesson.totalMarks,
      passingMarks: lesson.passingMarks,
      params: lesson.params,
      courseId: lesson.courseId,
      moduleId: lesson.moduleId,
      sampleLesson: lesson.sampleLesson,
      considerForPassing: lesson.considerForPassing,
      ordering: lesson.ordering,
      createdAt: lesson.createdAt,
      updatedAt: lesson.updatedAt,
      createdBy: lesson.createdBy,
      updatedBy: lesson.updatedBy,
    };

    // Extract associated lessons structure (static only, no tracking)
    if (lesson.associatedLesson && lesson.associatedLesson.length > 0) {
      staticLesson.associatedLesson = lesson.associatedLesson.map(
        (assocLesson: any) => ({
          lessonId: assocLesson.lessonId,
          parentId: assocLesson.parentId,
          tenantId: assocLesson.tenantId,
          organisationId: assocLesson.organisationId,
          title: assocLesson.title,
          alias: assocLesson.alias,
          status: assocLesson.status,
          description: assocLesson.description,
          image: assocLesson.image,
          startDatetime: assocLesson.startDatetime,
          endDatetime: assocLesson.endDatetime,
          storage: assocLesson.storage,
          noOfAttempts: assocLesson.noOfAttempts,
          attemptsGrade: assocLesson.attemptsGrade,
          allowResubmission: assocLesson.allowResubmission,
          format: assocLesson.format,
          subFormat: assocLesson.subFormat,
          mediaId: assocLesson.mediaId,
          media: assocLesson.media, // Include media relation object (static)
          prerequisites: assocLesson.prerequisites,
          idealTime: assocLesson.idealTime,
          resume: assocLesson.resume,
          totalMarks: assocLesson.totalMarks,
          passingMarks: assocLesson.passingMarks,
          params: assocLesson.params,
          courseId: assocLesson.courseId,
          moduleId: assocLesson.moduleId,
          sampleLesson: assocLesson.sampleLesson,
          considerForPassing: assocLesson.considerForPassing,
          ordering: assocLesson.ordering,
          createdAt: assocLesson.createdAt,
          updatedAt: assocLesson.updatedAt,
          createdBy: assocLesson.createdBy,
          updatedBy: assocLesson.updatedBy,
          // Include associated files structure (static only)
          associatedFiles: assocLesson.associatedFiles?.map((file: any) => ({
            associatedFileId: file.associatedFileId,
            mediaId: file.mediaId,
            media: file.media,
            ...file,
          })),
        }),
      );
    }

    // Extract associated files structure (static only)
    if (lesson.associatedFiles && lesson.associatedFiles.length > 0) {
      staticLesson.associatedFiles = lesson.associatedFiles.map(
        (file: any) => ({
          associatedFileId: file.associatedFileId,
          mediaId: file.mediaId,
          media: file.media,
          ...file,
        }),
      );
    }

    return staticLesson;
  }

  /**
   * Extract static hierarchy from module data (excluding tracking)
   *
   * This helper extracts ONLY static/shared module structure - NO user-specific tracking data.
   * Why tracking is excluded:
   * - Tracking data (progress, completedLessons) is user-specific and changes frequently
   * - Each user has different progress, so it must never be cached
   *
   * IMPORTANT: This extracts ALL static fields to ensure response structure matches DB exactly.
   *
   * @param module Module entity
   * @param staticLessons Static lesson hierarchy array (if lessons are included)
   * @returns Static module hierarchy without tracking data
   */
  private extractStaticModuleHierarchy(
    module: any,
    staticLessons?: StaticLessonHierarchy[],
  ): StaticModuleHierarchy {
    return {
      moduleId: module.moduleId,
      parentId: module.parentId,
      courseId: module.courseId,
      tenantId: module.tenantId,
      organisationId: module.organisationId,
      title: module.title,
      description: module.description,
      image: module.image,
      startDatetime: module.startDatetime,
      endDatetime: module.endDatetime,
      prerequisites: module.prerequisites,
      badgeTerm: module.badgeTerm,
      badgeId: module.badgeId,
      ordering: module.ordering,
      status: module.status,
      createdAt: module.createdAt,
      createdBy: module.createdBy,
      updatedAt: module.updatedAt,
      updatedBy: module.updatedBy,
      // Include lessons structure (static only, no tracking)
      lessons: staticLessons,
    };
  }

  /**
   * Extract static course hierarchy from course, modules, and lessons (excluding tracking)
   *
   * This helper extracts ONLY static/shared course structure - NO user-specific tracking or eligibility data.
   * Why hierarchy is cached:
   * - Course structure (modules, lessons) is identical for all users
   * - This static data rarely changes and can be safely cached
   *
   * Why tracking and eligibility are NOT cached:
   * - Tracking data (progress, status, timeSpent, completedLessons) is user-specific
   * - Eligibility checks depend on user's completion status of prerequisite courses
   * - Each user has different tracking and eligibility, so it must never be cached
   *
   * @param course Course entity
   * @param modules Array of module entities (if modules are included)
   * @param lessonsByModule Map of moduleId to lessons array (if lessons are included)
   * @returns Static course hierarchy without tracking or eligibility data
   */
  private extractStaticCourseHierarchy(
    course: Course,
    modules?: any[],
    lessonsByModule?: Map<string, any[]>,
  ): CourseHierarchy {
    const hierarchy: CourseHierarchy = {
      courseId: course.courseId,
      tenantId: course.tenantId,
      organisationId: course.organisationId,
      title: course.title,
      alias: course.alias,
      shortDescription: course.shortDescription,
      description: course.description,
      image: course.image,
      featured: course.featured,
      free: course.free,
      status: course.status,
      params: course.params,
      ordering: course.ordering,
      prerequisites: course.prerequisites,
      certificateTerm: course.certificateTerm,
    };

    // Extract modules hierarchy (static only, no tracking)
    if (modules && modules.length > 0) {
      hierarchy.modules = modules.map((module) => {
        // Extract lessons for this module (static only, no tracking)
        const moduleLessons = lessonsByModule?.get(module.moduleId) || [];
        const staticLessons = moduleLessons
          .filter((lesson) => !lesson.parentId) // Only parent lessons
          .map((lesson) => this.extractStaticLessonHierarchy(lesson));

        return this.extractStaticModuleHierarchy(module, staticLessons);
      });
    }

    return hierarchy;
  }

  /**
   * Find course hierarchy with tracking information
   *
   * This method implements Redis-based caching for the static course hierarchy.
   *
   * Caching Strategy:
   * - Caches ONLY static/shared hierarchy (course + modules + lessons structure)
   * - NEVER caches user-specific tracking data (progress, status, timeSpent, completedLessons)
   * - NEVER caches eligibility data (depends on user's prerequisite completion)
   *
   * Cache Behavior:
   * - On cache hit: Returns cached hierarchy immediately, then fetches tracking from DB and merges
   * - On cache miss: Fetches hierarchy from DB, caches it, then fetches tracking and merges
   * - When LMS_CACHE_ENABLED=false: Skips Redis entirely, fetches everything from DB
   *
   * Why hierarchy is cached:
   * - Course structure (modules, lessons) is identical for all users
   * - This static data rarely changes and can be safely cached
   * - Caching reduces database load for frequently accessed course structures
   *
   * Why tracking is NOT cached:
   * - Tracking data (progress, status, timeSpent, completedLessons) is user-specific
   * - Each user has different progress, so caching would return wrong data
   * - Tracking data changes frequently as users progress through the course
   *
   * @param courseId The course ID to find
   * @param userId The user ID for tracking data
   * @param tenantId The tenant ID for data isolation
   * @param organisationId The organization ID for data isolation
   * @param includeModules Whether to include modules in the response
   * @param includeLessons Whether to include lessons in the response
   * @param moduleId Optional moduleId to filter lessons for a specific module
   * @param authorizationToken Optional authorization token for external API calls
   */
  async findCourseHierarchyWithTracking(
    courseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
    includeModules: boolean = false,
    includeLessons: boolean = false,
    moduleId?: string,
    authorizationToken?: string,
  ): Promise<any> {
    // If includeLessons is true and moduleId is provided, only fetch that module and its lessons
    // If includeLessons is true and no moduleId, fetch all modules and all lessons
    // If includeModules is true and includeLessons is false, fetch only modules (no lessons)
    // If neither is set, return only course-level info

    // Batch load all required data efficiently using Promise.all
    const [course, isEnrolled, isCourseCompleted] = await Promise.all([
      this.courseRepository.findOne({
        where: {
          courseId,
          tenantId,
          organisationId,
          status: CourseStatus.PUBLISHED,
        },
      }),
      this.isUserEnrolled(courseId, userId, tenantId, organisationId),
      this.isCourseCompleted(courseId, userId, tenantId, organisationId),
    ]);

    if (!course) {
      throw new NotFoundException(RESPONSE_MESSAGES.ERROR.COURSE_NOT_FOUND);
    }
    if (!isEnrolled) {
      throw new BadRequestException(RESPONSE_MESSAGES.ERROR.USER_NOT_ENROLLED);
    }

    // Determine eligibility
    let eligibility: { isEligible: boolean; requiredCourses: any[] };
    if (isCourseCompleted) {
      eligibility = { isEligible: true, requiredCourses: [] };
    } else {
      eligibility = await this.checkCourseEligibility(
        course,
        userId,
        tenantId,
        organisationId,
      );
    }

    // If neither modules nor lessons are requested, return only course-level info
    // No caching needed for course-level only responses
    if (!includeModules && !includeLessons) {
      const courseTracking = await this.courseTrackRepository.findOne({
        where: { courseId, userId, tenantId, organisationId },
      });
      // Determine tracking status based on eligibility
      let trackingStatus = TrackingStatus.NOT_STARTED;
      if (!eligibility.isEligible) {
        trackingStatus = TrackingStatus.NOT_ELIGIBLE;
      } else if (courseTracking) {
        trackingStatus = courseTracking.status;
      }

      return {
        ...course,
        modules: [],
        tracking: courseTracking
          ? {
              ...courseTracking,
              status: trackingStatus,
              totalLessons: courseTracking.noOfLessons,
            }
          : {
              status: trackingStatus,
              progress: 0,
              completedLessons: 0,
              totalLessons: 0,
              lastAccessed: null,
              timeSpent: 0,
              startDatetime: null,
              endDatetime: null,
            },
        lastAccessedLesson: null,
        eligibility: {
          requiredCourses: eligibility.requiredCourses,
          isEligible: eligibility.isEligible,
        },
      };
    }

    // CACHE CHECK: Try to get static hierarchy from cache
    // Only cache when modules or lessons are requested (hierarchy structure is needed)
    // Use moduleId from request if provided (hierarchy may be filtered by module)
    let cachedHierarchy: CourseHierarchy | null = null;

    // Check cache for static hierarchy (only if caching is enabled)
    // When LMS_CACHE_ENABLED=false, this will return null and we'll fetch from DB
    cachedHierarchy = await this.cacheService.getCourseHierarchyCached(
      courseId,
      moduleId,
    );

    let modules: any[] = [];
    let lessons: any[] = [];
    let lessonsByModule = new Map<string, any[]>();

    // If cache miss, fetch hierarchy from database
    if (!cachedHierarchy) {
      // Build module where clause
      const moduleWhere: any = {
        courseId,
        tenantId,
        organisationId,
        status: ModuleStatus.PUBLISHED,
      };
      if (includeLessons && moduleId) {
        moduleWhere.moduleId = moduleId;
      }
      modules =
        includeModules || includeLessons
          ? await this.moduleRepository.find({
              where: moduleWhere,
              order: { ordering: 'ASC', createdAt: 'ASC' },
            })
          : [];
      if (includeLessons && moduleId && modules.length === 0) {
        throw new BadRequestException(
          RESPONSE_MESSAGES.ERROR.MODULE_NOT_FOUND_IN_COURSE(moduleId!),
        );
      }
      const moduleIds = modules.map((m) => m.moduleId);

      // Only fetch lessons when needed
      if (includeLessons) {
        const lessonWhere: any = {
          courseId,
          tenantId,
          organisationId,
          status: LessonStatus.PUBLISHED,
        };
        if (moduleId) {
          lessonWhere.moduleId = moduleId;
        } else {
          lessonWhere.moduleId = In(moduleIds);
        }
        // Fetch both parent and child lessons for display
        lessons = await this.lessonRepository.find({
          where: lessonWhere,
          order: { ordering: 'ASC', createdAt: 'ASC' },
          relations: [
            'media',
            'associatedLesson',
            'associatedLesson.media',
            'associatedLesson.associatedFiles',
            'associatedLesson.associatedFiles.media',
            'associatedFiles',
            'associatedFiles.media',
          ],
        });
        lessons.forEach((lesson) => {
          if (!lessonsByModule.has(lesson.moduleId)) {
            lessonsByModule.set(lesson.moduleId, []);
          }
          // Only add parent lessons to the module list, not child lessons
          if (!lesson.parentId) {
            const moduleLessons = lessonsByModule.get(lesson.moduleId);
            if (moduleLessons) {
              moduleLessons.push(lesson);
            }
          }
        });
      }

      // Extract static hierarchy and cache it
      // This caches ONLY the static structure - NO tracking data
      const staticHierarchy = this.extractStaticCourseHierarchy(
        course,
        modules,
        lessonsByModule,
      );
      await this.cacheService.setCourseHierarchyCached(
        courseId,
        staticHierarchy,
        moduleId,
      );

      // Use the extracted hierarchy for building response
      cachedHierarchy = staticHierarchy;
    } else {
      // Cache hit: Use cached hierarchy
      // Reconstruct modules and lessons from cached hierarchy for tracking merge
      // IMPORTANT: Include ALL fields to ensure response structure matches DB exactly
      if (cachedHierarchy.modules) {
        modules = cachedHierarchy.modules.map((module) => ({
          moduleId: module.moduleId,
          parentId: module.parentId,
          courseId: module.courseId || course.courseId,
          tenantId: module.tenantId || course.tenantId,
          organisationId: module.organisationId || course.organisationId,
          title: module.title,
          description: module.description,
          image: module.image,
          startDatetime: module.startDatetime,
          endDatetime: module.endDatetime,
          prerequisites: module.prerequisites,
          badgeTerm: module.badgeTerm,
          badgeId: module.badgeId,
          ordering: module.ordering,
          status: module.status,
          createdAt: module.createdAt,
          createdBy: module.createdBy,
          updatedAt: module.updatedAt,
          updatedBy: module.updatedBy,
        }));

        // Reconstruct lessons from cached hierarchy
        // When cache hit, we reconstruct lesson objects from cached static hierarchy
        // These lessons will be merged with tracking data fetched fresh from DB
        // IMPORTANT: Include ALL fields to ensure response structure matches DB exactly
        if (includeLessons) {
          cachedHierarchy.modules.forEach((module) => {
            if (module.lessons) {
              const reconstructedLessons = module.lessons.map((lesson) => ({
                lessonId: lesson.lessonId,
                parentId: lesson.parentId,
                tenantId: lesson.tenantId || course.tenantId,
                organisationId: lesson.organisationId || course.organisationId,
                title: lesson.title,
                alias: lesson.alias,
                status: lesson.status,
                description: lesson.description,
                image: lesson.image,
                startDatetime: lesson.startDatetime,
                endDatetime: lesson.endDatetime,
                storage: lesson.storage,
                noOfAttempts: lesson.noOfAttempts,
                attemptsGrade: lesson.attemptsGrade,
                allowResubmission: lesson.allowResubmission,
                format: lesson.format,
                subFormat: lesson.subFormat,
                mediaId: lesson.mediaId,
                media: lesson.media, // Include media relation object
                prerequisites: lesson.prerequisites,
                idealTime: lesson.idealTime,
                resume: lesson.resume,
                totalMarks: lesson.totalMarks,
                passingMarks: lesson.passingMarks,
                params: lesson.params,
                courseId: lesson.courseId || course.courseId,
                moduleId: lesson.moduleId || module.moduleId,
                sampleLesson: lesson.sampleLesson,
                considerForPassing: lesson.considerForPassing,
                ordering: lesson.ordering,
                createdAt: lesson.createdAt,
                updatedAt: lesson.updatedAt,
                createdBy: lesson.createdBy,
                updatedBy: lesson.updatedBy,
                // Include associated lessons structure (static only, tracking will be added later)
                associatedLesson: lesson.associatedLesson || [],
                // Include associated files structure (static only)
                associatedFiles: lesson.associatedFiles || [],
              }));

              lessonsByModule.set(module.moduleId, reconstructedLessons);

              // Flatten lessons for tracking queries (only parent lessons)
              reconstructedLessons.forEach((lesson) => {
                if (!lesson.parentId) {
                  lessons.push(lesson);
                }
              });
            }
          });
        }
      }
    }

    const moduleIds = modules.map((m) => m.moduleId);

    // Tracking - fetch lesson tracks only when lessons are fetched
    const courseTracking = await this.courseTrackRepository.findOne({
      where: { courseId, userId, tenantId, organisationId },
    });
    let lessonTracks: any[] = [];
    let lessonAttemptsByLesson = new Map(); // Map to store all attempts for each lesson
    let totalTimeSpent = 0;
    let lastAccessedLesson: any = null;
    if (includeLessons && lessons.length > 0) {
      // OPTIMIZATION: Filter lesson tracks by actual lesson IDs that were fetched
      // This reduces data fetched by 70-95% when moduleId is provided
      const lessonIds = lessons.map((l) => l.lessonId);

      // Also include associated lesson IDs if they exist (for associated lesson tracking)
      const associatedLessonIds: string[] = [];
      lessons.forEach((lesson) => {
        if (lesson.associatedLesson && lesson.associatedLesson.length > 0) {
          lesson.associatedLesson.forEach((assocLesson: any) => {
            if (
              assocLesson.lessonId &&
              !lessonIds.includes(assocLesson.lessonId)
            ) {
              associatedLessonIds.push(assocLesson.lessonId);
            }
          });
        }
      });

      // Combine all lesson IDs that need tracking data
      const allLessonIds = [...lessonIds, ...associatedLessonIds];

      // Only query if we have lesson IDs to filter by
      if (allLessonIds.length > 0) {
        lessonTracks = await this.lessonTrackRepository.find({
          where: {
            userId,
            courseId,
            tenantId,
            organisationId,
            lessonId: In(allLessonIds), // ✅ Only fetch tracks for lessons we need
          },
          order: { updatedAt: 'DESC', attempt: 'DESC' },
        });
      }

      // Group all attempts by lessonId
      lessonTracks.forEach((track) => {
        if (!lessonAttemptsByLesson.has(track.lessonId)) {
          lessonAttemptsByLesson.set(track.lessonId, []);
        }
        lessonAttemptsByLesson.get(track.lessonId).push(track);
      });

      totalTimeSpent = lessonTracks.reduce(
        (sum, track) => sum + (track.timeSpent || 0),
        0,
      );
      if (
        courseTracking &&
        courseTracking.status !== TrackingStatus.COMPLETED &&
        lessonTracks.length > 0
      ) {
        const lastTrack = lessonTracks[0];
        lastAccessedLesson = {
          lessonId: lastTrack.lessonId,
          attempt: {
            attemptId: lastTrack.lessonTrackId,
            attemptNumber: lastTrack.attempt,
            status: lastTrack.status,
            startDatetime: lastTrack.startDatetime,
            endDatetime: lastTrack.endDatetime,
            score: lastTrack.score,
            completionPercentage: lastTrack.completionPercentage || 0,
            timeSpent: lastTrack.timeSpent || 0,
            lastAccessed: lastTrack.updatedAt,
            totalContent: lastTrack.totalContent || 0,
            currentPosition: lastTrack.currentPosition || 0,
          },
        };
      }
    }

    // OPTIMIZATION: Filter module tracks by actual module IDs that were fetched
    // This reduces data fetched by 60-80% when only specific modules are requested
    const moduleTracks =
      (includeModules || includeLessons) && moduleIds.length > 0
        ? await this.moduleTrackRepository.find({
            where: {
              userId,
              tenantId,
              organisationId,
              moduleId: In(moduleIds), // ✅ Only fetch tracks for modules we need
            },
          })
        : [];
    const moduleTrackMap = new Map();
    moduleTracks.forEach((track) => {
      moduleTrackMap.set(track.moduleId, track);
    });

    // Fetch assessment metadata (aiEnabled, aiRubricId) for feedback/reflection/assessment lessons
    const ASSESSMENT_SUBFORMATS = new Set([
      'feedback',
      'reflection.prompt',
      'assessment',
    ]);
    const assessmentDataMap = new Map<
      string,
      { aiEnabled: boolean; aiRubricId: string | null }
    >();
    if (includeLessons) {
      const assessmentBase = this.configService
        .get<string>('ASSESSMENT_SERVICE_URL', '')
        .replace(/\/$/, '');
      const testIds = new Set<string>();
      lessonsByModule.forEach((moduleLessons) => {
        moduleLessons.forEach((lesson) => {
          if (
            ASSESSMENT_SUBFORMATS.has(lesson.subFormat) &&
            lesson.media?.path
          ) {
            testIds.add(lesson.media.path);
          }
        });
      });
      if (assessmentBase && testIds.size > 0) {
        await Promise.all(
          Array.from(testIds).map(async (testId) => {
            try {
              const { data } = await axios.get(
                `${assessmentBase}/tests/${testId}?includeHierarchy=false`,
                {
                  headers: {
                    tenantid: tenantId,
                    organisationid: organisationId,
                  },
                  timeout: 10000,
                },
              );
              const result = data?.result;
              console.log(result, 'result');

              if (result) {
                assessmentDataMap.set(testId, {
                  aiEnabled: result.aiEnabled ?? false,
                  aiRubricId: result.aiRubricId ?? null,
                });
              }
            } catch (error) {
              console.error(error);
            }
          }),
        );
      }
    }

    // Build modules with tracking
    const modulesWithTracking = modules.map((module) => {
      let lessonsWithTracking: any[] = [];
      if (includeLessons) {
        const moduleLessons = lessonsByModule.get(module.moduleId) || [];
        lessonsWithTracking = moduleLessons.map((lesson) => {
          const lessonAttempts =
            lessonAttemptsByLesson.get(lesson.lessonId) || [];
          const bestAttempt = this.calculateBestAttempt(
            lessonAttempts,
            lesson.attemptsGrade,
          );
          const responseAttempt = this.getAttemptForHierarchyTrackingResponse(
            lessonAttempts,
            lesson.attemptsGrade,
          );

          // Process associated lessons if they exist
          let associatedLessonsWithTracking: any[] = [];
          if (lesson.associatedLesson && lesson.associatedLesson.length > 0) {
            associatedLessonsWithTracking = lesson.associatedLesson.map(
              (associatedLesson) => {
                const associatedAttempts =
                  lessonAttemptsByLesson.get(associatedLesson.lessonId) || [];
                const associatedBestAttempt = this.calculateBestAttempt(
                  associatedAttempts,
                  associatedLesson.attemptsGrade,
                );
                const associatedResponseAttempt =
                  this.getAttemptForHierarchyTrackingResponse(
                    associatedAttempts,
                    associatedLesson.attemptsGrade,
                  );

                return {
                  ...associatedLesson,
                  tracking: associatedBestAttempt
                    ? {
                        status: associatedBestAttempt.status,
                        canResume: associatedLesson.allowResubmission
                          ? true
                          : (associatedLesson.resume ?? true) &&
                            associatedResponseAttempt &&
                            (associatedResponseAttempt.status ===
                              TrackingStatus.STARTED ||
                              associatedResponseAttempt.status ===
                                TrackingStatus.INCOMPLETE),
                        canReattempt: associatedLesson.allowResubmission
                          ? true
                          : (associatedLesson.noOfAttempts === 0 ||
                              (associatedResponseAttempt &&
                                associatedResponseAttempt.attempt <
                                  associatedLesson.noOfAttempts)) &&
                            associatedResponseAttempt &&
                            associatedResponseAttempt.status ===
                              TrackingStatus.COMPLETED,
                        completionPercentage:
                          associatedBestAttempt.completionPercentage || 0,
                        lastAccessed: associatedBestAttempt.updatedAt,
                        timeSpent: associatedBestAttempt.timeSpent || 0,
                        score: associatedBestAttempt.score,
                        attempt: associatedResponseAttempt
                          ? {
                              attemptId:
                                associatedResponseAttempt.lessonTrackId,
                              attemptNumber: associatedResponseAttempt.attempt,
                              startDatetime:
                                associatedResponseAttempt.startDatetime,
                              endDatetime:
                                associatedResponseAttempt.endDatetime,
                              totalContent:
                                associatedResponseAttempt.totalContent || 0,
                              currentPosition:
                                associatedResponseAttempt.currentPosition || 0,
                            }
                          : null,
                      }
                    : {
                        status: TrackingStatus.NOT_STARTED,
                        progress: 0,
                        lastAccessed: null,
                        timeSpent: 0,
                        score: null,
                        attempt: null,
                      },
                };
              },
            );
          }

          // Add event data for event format lessons
          // let eventData = null;
          // if (lesson.format === 'event' && lesson.media && lesson.media.source && eventDataMap.has(lesson.media.source)) {
          //   eventData = eventDataMap.get(lesson.media.source);
          // }

          const assessmentMeta =
            ASSESSMENT_SUBFORMATS.has(lesson.subFormat) && lesson.media?.path
              ? assessmentDataMap.get(lesson.media.path)
              : undefined;

          return {
            ...lesson,
            media: assessmentMeta
              ? {
                  ...lesson.media,
                  aiEnabled: assessmentMeta.aiEnabled,
                  aiRubricId: assessmentMeta.aiRubricId,
                }
              : lesson.media,
            associatedLesson: associatedLessonsWithTracking,
            // eventData,
            tracking: bestAttempt
              ? {
                  status: bestAttempt.status,
                  canResume: lesson.allowResubmission
                    ? true
                    : (lesson.resume ?? true) &&
                      responseAttempt &&
                      (responseAttempt.status === TrackingStatus.STARTED ||
                        responseAttempt.status === TrackingStatus.INCOMPLETE),
                  canReattempt: lesson.allowResubmission
                    ? true
                    : (lesson.noOfAttempts === 0 ||
                        (responseAttempt &&
                          responseAttempt.attempt < lesson.noOfAttempts)) &&
                      responseAttempt &&
                      responseAttempt.status === TrackingStatus.COMPLETED,
                  completionPercentage: bestAttempt.completionPercentage || 0,
                  lastAccessed: bestAttempt.updatedAt,
                  timeSpent: bestAttempt.timeSpent || 0,
                  score: bestAttempt.score,
                  attempt: responseAttempt
                    ? {
                        attemptId: responseAttempt.lessonTrackId,
                        attemptNumber: responseAttempt.attempt,
                        startDatetime: responseAttempt.startDatetime,
                        endDatetime: responseAttempt.endDatetime,
                        totalContent: responseAttempt.totalContent || 0,
                        currentPosition: responseAttempt.currentPosition || 0,
                      }
                    : null,
                }
              : {
                  status: TrackingStatus.NOT_STARTED,
                  progress: 0,
                  lastAccessed: null,
                  timeSpent: 0,
                  score: null,
                  attempt: null,
                },
          };
        });
      }
      const moduleTrack = moduleTrackMap.get(module.moduleId);
      return {
        ...module,
        lessons: lessonsWithTracking, // Will be empty array if not includeLessons
        tracking: moduleTrack
          ? {
              status: moduleTrack.status,
              progress: moduleTrack.progress,
              completedLessons: moduleTrack.completedLessons,
              totalLessons: moduleTrack.totalLessons,
            }
          : {
              status: TrackingStatus.NOT_STARTED,
              progress: 0,
              completedLessons: 0,
              totalLessons: (lessonsByModule.get(module.moduleId) || []).filter(
                (lesson) => !lesson.parentId,
              ).length,
            },
      };
    });

    // If includeLessons and moduleId, return only the target module with lessons
    if (includeLessons && moduleId) {
      const targetModule = modulesWithTracking[0];
      return {
        ...targetModule,
        courseId: course.courseId,
        tenantId: course.tenantId,
        organisationId: course.organisationId,
        eligibility: {
          requiredCourses: eligibility.requiredCourses,
          isEligible: eligibility.isEligible,
        },
      };
    }

    // Otherwise, return the full structure as requested

    const courseProgress =
      courseTracking?.completedLessons && courseTracking.noOfLessons > 0
        ? Math.round(
            (courseTracking?.completedLessons / courseTracking.noOfLessons) *
              100,
          )
        : 0;

    // Determine tracking status based on eligibility
    let trackingStatus = TrackingStatus.NOT_STARTED;
    if (!eligibility.isEligible) {
      trackingStatus = TrackingStatus.NOT_ELIGIBLE;
    } else if (courseTracking) {
      trackingStatus = courseTracking.status;
    }

    return {
      ...course,
      modules: modulesWithTracking,
      tracking: courseTracking
        ? {
            status: trackingStatus,
            progress: courseProgress,
            completedLessons: courseTracking.completedLessons,
            totalLessons: courseTracking.noOfLessons,
            lastAccessed: courseTracking.lastAccessedDate,
            timeSpent: totalTimeSpent,
            startDatetime: courseTracking.startDatetime,
            endDatetime: courseTracking.endDatetime,
          }
        : {
            status: trackingStatus,
            progress: 0,
            completedLessons: 0,
            totalLessons: 0,
            lastAccessed: null,
            timeSpent: 0,
            startDatetime: null,
            endDatetime: null,
          },
      lastAccessedLesson,
      eligibility: {
        requiredCourses: eligibility.requiredCourses,
        isEligible: eligibility.isEligible,
      },
    };
  }

  /**
   * Helper method to find the most recent access time from a collection of tracked items
   */
  private findMostRecentAccess(items: any[]): Date | null {
    const dates = items
      .map((item) => item.tracking?.lastAccessed)
      .filter((date) => date !== null && date !== undefined);

    if (dates.length === 0) return null;

    return new Date(
      Math.max(
        ...dates.map((date) =>
          date instanceof Date ? date.getTime() : new Date(date).getTime(),
        ),
      ),
    );
  }

  /**
   * Calculate the best attempt based on the grading method
   * @param attempts Array of lesson attempts
   * @param gradingMethod The grading method to use
   * @returns The best attempt based on the grading method
   */
  private calculateBestAttempt(
    attempts: LessonTrack[],
    gradingMethod: AttemptsGradeMethod,
  ): LessonTrack | null {
    if (!attempts || attempts.length === 0) {
      return null;
    }

    switch (gradingMethod) {
      case AttemptsGradeMethod.FIRST_ATTEMPT:
        return attempts.sort((a, b) => a.attempt - b.attempt)[0];

      case AttemptsGradeMethod.LAST_ATTEMPT:
        // For LAST_ATTEMPT grading, prefer the last completed attempt
        const lastCompletedAttempt = this.getLastCompletedAttempt(attempts);
        return (
          lastCompletedAttempt ||
          attempts.sort((a, b) => b.attempt - a.attempt)[0]
        );

      case AttemptsGradeMethod.HIGHEST:
        return attempts.reduce((best, current) => {
          const bestScore = best.score || 0;
          const currentScore = current.score || 0;
          return currentScore > bestScore ? current : best;
        });

      case AttemptsGradeMethod.AVERAGE:
        // For average, we need to calculate averages and return a synthetic attempt
        const totalScore = attempts.reduce(
          (sum, attempt) => sum + (attempt.score || 0),
          0,
        );
        const totalCompletion = attempts.reduce(
          (sum, attempt) => sum + (attempt.completionPercentage || 0),
          0,
        );
        const totalTimeSpent = attempts.reduce(
          (sum, attempt) => sum + (attempt.timeSpent || 0),
          0,
        );

        const avgScore = totalScore / attempts.length;
        const avgCompletion = totalCompletion / attempts.length;
        const avgTimeSpent = totalTimeSpent / attempts.length;

        // Return the attempt with the closest score to average, or the last attempt if no score
        const attemptWithClosestScore = attempts.reduce((closest, current) => {
          const closestDiff = Math.abs((closest.score || 0) - avgScore);
          const currentDiff = Math.abs((current.score || 0) - avgScore);
          return currentDiff < closestDiff ? current : closest;
        });

        // Create a synthetic attempt with average values
        return {
          ...attemptWithClosestScore,
          score: Math.round(avgScore),
          completionPercentage: Math.round(avgCompletion),
          timeSpent: Math.round(avgTimeSpent),
        };

      default:
        // Default to last attempt
        return attempts.sort((a, b) => b.attempt - a.attempt)[0];
    }
  }

  /**
   * Get the last attempt for a lesson (for attempt object in response)
   * @param attempts Array of lesson attempts
   * @returns The last attempt
   */
  private getLastAttempt(attempts: LessonTrack[]): LessonTrack | null {
    if (!attempts || attempts.length === 0) {
      return null;
    }
    return attempts.sort((a, b) => b.attempt - a.attempt)[0];
  }

  /**
   * Choose attempt payload for hierarchy tracking response.
   * For first_attempt grading, if attempt 1 is still incomplete, return it.
   * Otherwise keep existing behavior and return the last attempt.
   */
  private getAttemptForHierarchyTrackingResponse(
    attempts: LessonTrack[],
    gradingMethod: AttemptsGradeMethod,
  ): LessonTrack | null {
    if (!attempts || attempts.length === 0) {
      return null;
    }

    if (gradingMethod === AttemptsGradeMethod.FIRST_ATTEMPT) {
      const firstAttempt = attempts.find((attempt) => attempt.attempt === 1);
      if (
        firstAttempt &&
        firstAttempt.status !== TrackingStatus.COMPLETED &&
        firstAttempt.status !== TrackingStatus.SUBMITTED
      ) {
        return firstAttempt;
      }
    }

    return this.getLastAttempt(attempts);
  }

  /**
   * Get the last completed attempt for a lesson
   * @param attempts Array of lesson attempts
   * @returns The last completed attempt
   */
  private getLastCompletedAttempt(attempts: LessonTrack[]): LessonTrack | null {
    if (!attempts || attempts.length === 0) {
      return null;
    }

    // Filter only completed attempts and sort by attempt number descending
    const completedAttempts = attempts
      .filter((attempt) => attempt.status === TrackingStatus.COMPLETED)
      .sort((a, b) => b.attempt - a.attempt);

    return completedAttempts.length > 0 ? completedAttempts[0] : null;
  }

  /**
   * Check if a user has completed a specific course
   * @param courseId The course ID to check
   * @param userId The user ID
   * @param tenantId The tenant ID
   * @param organisationId The organization ID
   * @returns Promise<boolean> True if course is completed, false otherwise
   */
  private async isCourseCompleted(
    courseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<boolean> {
    const courseTrack = await this.courseTrackRepository.findOne({
      where: {
        courseId,
        userId,
        tenantId,
        organisationId,
      },
    });

    return courseTrack?.status === TrackingStatus.COMPLETED;
  }

  /**
   * Check if user is enrolled in the course
   * @param courseId The course ID to check
   * @param userId The user ID
   * @param tenantId The tenant ID
   * @param organisationId The organization ID
   * @returns Promise<boolean> True if user is enrolled, false otherwise
   */
  private async isUserEnrolled(
    courseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<boolean> {
    const enrollment = await this.userEnrollmentRepository.findOne({
      where: {
        courseId,
        userId,
        tenantId,
        organisationId,
        status: EnrollmentStatus.PUBLISHED,
      },
    });

    return !!enrollment;
  }

  /**
   * Check course eligibility based on prerequisite courses
   * @param course The course to check eligibility for
   * @param userId The user ID
   * @param tenantId The tenant ID
   * @param organisationId The organization ID
   * @returns Promise<{isEligible: boolean, requiredCourses: any[]}>
   */
  private async checkCourseEligibility(
    course: Course,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ isEligible: boolean; requiredCourses: any[] }> {
    // If no prerequisites, user is eligible
    if (!course.prerequisites || course.prerequisites.length === 0) {
      return {
        isEligible: true,
        requiredCourses: [],
      };
    }

    const currentCourseCohortId = course.params?.cohortId;

    // OPTIMIZED: Batch fetch all prerequisite courses in a single query (fixes N+1 problem)
    const prerequisiteCourses = await this.courseRepository.find({
      where: {
        courseId: In(course.prerequisites),
        tenantId,
        organisationId,
        status: CourseStatus.PUBLISHED,
      },
      select: ['courseId', 'title', 'params'],
    });

    // Create a map for quick lookup
    const prerequisiteCourseMap = new Map(
      prerequisiteCourses.map((c) => [c.courseId, c]),
    );

    // OPTIMIZED: Batch fetch all course completion statuses in a single query (fixes N+1 problem)
    const prerequisiteCourseIds = prerequisiteCourses.map((c) => c.courseId);
    const completedCourseTracks =
      prerequisiteCourseIds.length > 0
        ? await this.courseTrackRepository.find({
            where: {
              courseId: In(prerequisiteCourseIds),
              userId,
              tenantId,
              organisationId,
              status: TrackingStatus.COMPLETED,
            },
            select: ['courseId'],
          })
        : [];

    // Create a set of completed course IDs for quick lookup
    const completedCourseIds = new Set(
      completedCourseTracks.map((track) => track.courseId),
    );

    // Build required courses array with batch-fetched data
    const requiredCourses: any[] = [];
    let allCompleted = true;

    for (const requiredCourseId of course.prerequisites) {
      const requiredCourse = prerequisiteCourseMap.get(requiredCourseId);

      if (!requiredCourse) {
        // If required course doesn't exist, consider it as not completed
        requiredCourses.push({
          courseId: requiredCourseId,
          title: 'Unknown Course',
          completed: false,
        });
        allCompleted = false;
        continue;
      }

      // Check completion status from batch-fetched data
      const isCompleted = completedCourseIds.has(requiredCourseId);

      requiredCourses.push({
        courseId: requiredCourseId,
        title: requiredCourse.title,
        completed: isCompleted,
      });

      if (!isCompleted) {
        allCompleted = false;
      }
    }

    return {
      isEligible: allCompleted,
      requiredCourses,
    };
  }

  /**
   * Update a course
   * @param courseId The course ID to update
   * @param updateCourseDto The data to update
   * @param userId The user ID making the update
   * @param tenantId The tenant ID for data isolation
   * @param organisationId The organization ID for data isolation
   * @param image Optional image file for the course
   */
  async update(
    courseId: string,
    updateCourseDto: any,
    userId: string,
    tenantId: string,
    organisationId: string,
    image?: Express.Multer.File,
  ): Promise<Course> {
    // Find the course with tenant/org filtering
    const course = await this.findOne(courseId, tenantId, organisationId);

    // Additional validation if both tenant and org IDs are provided
    if (
      tenantId &&
      organisationId &&
      (course.tenantId !== tenantId || course.organisationId !== organisationId)
    ) {
      throw new NotFoundException(RESPONSE_MESSAGES.ERROR.COURSE_NOT_FOUND);
    }

    // If title is changed but no alias provided, generate one from the title
    if (
      updateCourseDto.title &&
      updateCourseDto.title !== course.title &&
      !updateCourseDto.alias
    ) {
      updateCourseDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
        updateCourseDto.title,
        this.courseRepository,
        tenantId,
        organisationId,
      );
    }

    // Check for alias uniqueness if alias is being updated
    if (updateCourseDto.alias && updateCourseDto.alias !== course.alias) {
      const whereClause: any = {
        alias: updateCourseDto.alias,
        tenantId,
        courseId: Not(courseId),
        status: Not(CourseStatus.ARCHIVED),
      };

      if (organisationId) {
        whereClause.organisationId = organisationId;
      }

      const existingCourse = await this.courseRepository.findOne({
        where: whereClause as FindOptionsWhere<Course>,
      });

      // If the alias already exists, generate a new unique one
      if (existingCourse) {
        const originalAlias = updateCourseDto.alias;
        updateCourseDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
          originalAlias,
          this.courseRepository,
          tenantId,
          organisationId,
        );
        this.logger.log(
          `Alias '${originalAlias}' already exists. Generated new alias: ${updateCourseDto.alias}`,
        );
      }
    }

    // Handle rewardType and templateId - handle boolean values for backward compatibility
    if (typeof updateCourseDto.rewardType === 'boolean') {
      updateCourseDto.rewardType = updateCourseDto.rewardType
        ? 'certificate'
        : null;
    }
    if (typeof updateCourseDto.templateId === 'boolean') {
      updateCourseDto.templateId = updateCourseDto.templateId
        ? HelperUtil.generateUuid()
        : null;
    }

    const updatedCourse = this.courseRepository.merge(course, {
      ...updateCourseDto,
      updatedBy: userId,
    });

    const savedCourse = await this.courseRepository.save(updatedCourse);

    // Cache the new course and invalidate related caches
    await Promise.all([
      this.cacheService.setCourse(savedCourse),
      this.cacheService.invalidateCourse(courseId, tenantId, organisationId),
      this.cacheService.invalidateCourseHierarchyCache(courseId),
      this.cacheService.invalidateCourseMetaCache(courseId),
      // Invalidate course enrollment cache when course is updated
      this.cacheService.invalidateCourseEnrollments(
        courseId,
        tenantId,
        organisationId,
      ),
    ]);
    this.devRevSyncQueue?.enqueueCourse(courseId); // DevRev: name, dates, status
    return savedCourse;
  }

  /**
   * Remove a course (archive it)
   * @param courseId The course ID to remove
   * @param tenantId The tenant ID for data isolation
   * @param organisationId The organization ID for data isolation
   */
  async remove(
    courseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ success: boolean; message: string }> {
    try {
      const course = await this.findOne(courseId, tenantId, organisationId);

      // Use a database transaction to ensure data consistency
      const result = await this.courseRepository.manager.transaction(
        async (transactionalEntityManager) => {
          // Archive all modules for this course in bulk
          const moduleArchiveResult = await transactionalEntityManager.update(
            Module,
            {
              courseId,
              tenantId,
              organisationId,
              status: Not(ModuleStatus.ARCHIVED),
            },
            {
              status: ModuleStatus.ARCHIVED,
              updatedBy: userId,
              updatedAt: new Date(),
            },
          );

          // Archive all lessons for this course in bulk
          const lessonArchiveResult = await transactionalEntityManager.update(
            Lesson,
            {
              courseId,
              tenantId,
              organisationId,
              status: Not(LessonStatus.ARCHIVED),
            },
            {
              status: LessonStatus.ARCHIVED,
              updatedBy: userId,
              updatedAt: new Date(),
            },
          );

          this.logger.log(
            `Archived ${moduleArchiveResult.affected || 0} modules and ${lessonArchiveResult.affected || 0} lessons for course ${courseId}`,
          );

          // Archive the course
          course.status = CourseStatus.ARCHIVED;
          course.updatedBy = userId;
          course.updatedAt = new Date();
          await transactionalEntityManager.save(Course, course);

          return { moduleArchiveResult, lessonArchiveResult };
        },
      );

      // Invalidate all related caches after successful transaction
      await Promise.all([
        this.cacheService.invalidateCourse(courseId, tenantId, organisationId),
        // Invalidate course enrollment cache when course is deleted
        this.cacheService.invalidateCourseEnrollments(
          courseId,
          tenantId,
          organisationId,
        ),
      ]);

      this.devRevSyncQueue?.enqueueCourse(courseId); // DevRev: status Unpublished

      return {
        success: true,
        message:
          RESPONSE_MESSAGES.COURSE_DELETED || 'Course deleted successfully',
      };
    } catch (error) {
      this.logger.error(`Error removing course: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Clone a course with all its modules, lessons, and media
   */
  async cloneCourse(
    courseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
    authorization: string,
    newCohortId?: string,
    newPathwayId?: string,
  ): Promise<Course> {
    this.logger.log(`Cloneing course: ${courseId}`);

    if (newCohortId && newPathwayId) {
      throw new BadRequestException(
        'Either newCohortId or newPathwayId must be provided, but not both.',
      );
    }

    try {
      // Use a database transaction to ensure data consistency
      const result = await this.courseRepository.manager.transaction(
        async (transactionalEntityManager) => {
          // Find the original course
          const originalCourse = await transactionalEntityManager.findOne(
            Course,
            {
              where: {
                courseId,
                tenantId,
                organisationId,
              },
            },
          );

          if (!originalCourse) {
            throw new NotFoundException(
              RESPONSE_MESSAGES.ERROR.COURSE_NOT_FOUND,
            );
          }

          // Generate title and alias for the copied course
          const newTitle = `${originalCourse.title} (Copy)`;
          const newAlias = originalCourse.alias + '-copy';

          const resolvedOrdering =
            await this.orderingService.resolveCloneCourseOrdering(
              originalCourse.ordering,
              tenantId,
              organisationId,
              transactionalEntityManager,
            );

          // Create the new course
          const newCourseData = {
            ...originalCourse,
            title: newTitle,
            alias: newAlias,
            status: CourseStatus.PUBLISHED,
            ordering: resolvedOrdering,
            createdBy: userId,
            updatedBy: userId,
            // Remove properties that should not be copied
            courseId: undefined,
            startDatetime: undefined,
            endDatetime: undefined,
            certificateGenDateTime: undefined,
            certificateIssueDateTime: undefined,
            prerequisites: undefined,
            params: this.buildClonedCourseParams(
              originalCourse.params,
              newCohortId,
              newPathwayId,
            ),
          };

          this.logger.log(`Creating new course with title: ${newTitle}`);

          const newCourse = transactionalEntityManager.create(
            Course,
            newCourseData,
          );
          const savedCourse = await transactionalEntityManager.save(
            Course,
            newCourse,
          );
          const result = Array.isArray(savedCourse)
            ? savedCourse[0]
            : savedCourse;

          // Clone modules and their content
          await this.cloneModulesWithTransaction(
            originalCourse.courseId,
            result.courseId,
            userId,
            tenantId,
            organisationId,
            transactionalEntityManager,
            authorization,
          );

          this.logger.log(`Course copied successfully: ${result.courseId}`);
          return result;
        },
      );

      // Handle cache operations after successful transaction
      await this.cacheService.invalidateCourse(
        courseId,
        tenantId,
        organisationId,
      );

      return result;
    } catch (error) {
      this.logger.error(
        `Error cloning course ${courseId}: ${error.message}`,
        error.stack,
      );

      throw error;
    }
  }

  /**
   * Point the cloned course at the target cohort or pathway.
   * A pathway target drops cohortId so the copy only shows under that pathway.
   */
  private buildClonedCourseParams(
    originalParams: Record<string, any>,
    newCohortId?: string,
    newPathwayId?: string,
  ): Record<string, any> {
    if (newPathwayId) {
      const { cohortId, ...rest } = originalParams ?? {};
      return { ...rest, pathwayId: newPathwayId };
    }
    if (newCohortId) {
      return { ...originalParams, cohortId: newCohortId };
    }
    return originalParams;
  }

  /**
   * Clone modules for a course using transaction
   */
  private async cloneModulesWithTransaction(
    originalCourseId: string,
    newCourseId: string,
    userId: string,
    tenantId: string,
    organisationId: string,
    transactionalEntityManager: any,
    authorization: string,
  ): Promise<void> {
    try {
      // Get only top-level modules (parentId is null or undefined)
      const modules = await transactionalEntityManager.find(Module, {
        where: {
          courseId: originalCourseId,
          parentId: IsNull(), // Explicitly check for null parentId
          status: Not(ModuleStatus.ARCHIVED),
          tenantId,
          organisationId,
        },
        order: { ordering: 'ASC' },
      });

      if (!modules || modules.length === 0) {
        this.logger.warn(
          `No top-level modules found for course ${originalCourseId}`,
        );
        return;
      }

      // Clone each module
      for (const module of modules) {
        try {
          await this.modulesService.cloneModuleWithTransaction(
            module,
            newCourseId,
            userId,
            tenantId,
            organisationId,
            transactionalEntityManager,
            authorization,
          );
        } catch (error) {
          this.logger.error(
            `Error cloning module ${module.moduleId}: ${error.message}`,
          );
          throw new Error(
            `${RESPONSE_MESSAGES.ERROR.MODULE_COPY_FAILED}: ${module.title}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Error in cloneModulesWithTransaction: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Update the entire course structure including module and lesson ordering
   * and moving lessons between modules
   */
  async updateCourseStructure(
    courseId: string,
    courseStructureDto: CourseStructureDto,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ success: boolean; message: string }> {
    this.logger.log(
      `Updating course structure for course ${courseId}: ${JSON.stringify(courseStructureDto)}`,
    );

    try {
      // Use Repository Manager transaction approach
      const result = await this.courseRepository.manager.transaction(
        async (transactionalEntityManager) => {
          // Validate that course exists
          const course = await transactionalEntityManager.findOne(Course, {
            where: {
              courseId,
              status: Not(CourseStatus.ARCHIVED),
              tenantId,
              organisationId,
            },
          });

          if (!course) {
            throw new NotFoundException(
              RESPONSE_MESSAGES.ERROR.COURSE_NOT_FOUND,
            );
          }

          // Check if any users have started tracking this course
          const courseTrackingCount = await transactionalEntityManager.count(
            CourseTrack,
            {
              where: {
                courseId,
                tenantId,
                organisationId,
              },
            },
          );

          const hasCourseTracking = courseTrackingCount > 0;

          // Extract all module IDs and lesson IDs from the request
          const requestModuleIds = courseStructureDto.modules.map(
            (m) => m.moduleId,
          );
          const requestLessonIds = courseStructureDto.modules
            .flatMap((m) => m.lessons || [])
            .map((l) => l.lessonId);

          // Get all existing modules and lessons for this course
          const existingModules = await transactionalEntityManager.find(
            Module,
            {
              where: {
                courseId,
                status: Not(ModuleStatus.ARCHIVED),
                tenantId,
                organisationId,
              },
              select: ['moduleId'],
            },
          );

          const existingLessons = await transactionalEntityManager.find(
            Lesson,
            {
              where: {
                courseId,
                status: Not(LessonStatus.ARCHIVED),
                tenantId,
                organisationId,
              },
              select: ['lessonId'],
            },
          );

          const existingModuleIds = existingModules.map((m) => m.moduleId);
          const existingLessonIds = existingLessons.map((l) => l.lessonId);

          // Validate that request contains all existing modules
          const missingModuleIds = existingModuleIds.filter(
            (id) => !requestModuleIds.includes(id),
          );
          if (missingModuleIds.length > 0) {
            throw new BadRequestException(
              RESPONSE_MESSAGES.ERROR.MISSING_MODULES_IN_STRUCTURE(
                missingModuleIds.length,
                missingModuleIds.join(', '),
              ),
            );
          }

          // Validate that request contains all existing lessons
          const missingLessonIds = existingLessonIds.filter(
            (id) => !requestLessonIds.includes(id),
          );
          if (missingLessonIds.length > 0) {
            throw new BadRequestException(
              RESPONSE_MESSAGES.ERROR.MISSING_LESSONS_IN_STRUCTURE(
                missingLessonIds.length,
                missingLessonIds.join(', '),
              ),
            );
          }

          // Validate that all modules in request exist and belong to the course
          const modules = await transactionalEntityManager.find(Module, {
            where: {
              moduleId: In(requestModuleIds),
              courseId,
              status: Not(ModuleStatus.ARCHIVED),
              tenantId,
              organisationId,
            },
          });

          if (modules.length !== requestModuleIds.length) {
            throw new BadRequestException(
              RESPONSE_MESSAGES.ERROR.SOME_MODULES_NOT_FOUND,
            );
          }

          // Validate that all lessons in request exist
          if (requestLessonIds.length > 0) {
            const lessons = await transactionalEntityManager.find(Lesson, {
              where: {
                lessonId: In(requestLessonIds),
                courseId,
                tenantId,
                organisationId,
              },
            });

            if (lessons.length !== requestLessonIds.length) {
              throw new BadRequestException(
                RESPONSE_MESSAGES.ERROR.LESSONS_NOT_FOUND_IN_STRUCTURE,
              );
            }

            // If course tracking has started, validate that lessons are not being moved between modules
            if (hasCourseTracking) {
              const currentLessons = await transactionalEntityManager.find(
                Lesson,
                {
                  where: {
                    courseId,
                    tenantId,
                    organisationId,
                  },
                  select: ['lessonId', 'moduleId'],
                },
              );

              // Create a map of current lesson module assignments
              const currentLessonModuleMap = new Map(
                currentLessons.map((lesson) => [
                  lesson.lessonId,
                  lesson.moduleId,
                ]),
              );

              // Check if any lesson is being moved to a different module
              const lessonMovementDetected = courseStructureDto.modules
                .filter((m) => m.lessons && m.lessons.length > 0)
                .some((moduleStructure) =>
                  moduleStructure.lessons!.some((lessonStructure) => {
                    const currentModuleId = currentLessonModuleMap.get(
                      lessonStructure.lessonId,
                    );
                    return (
                      currentModuleId &&
                      currentModuleId !== moduleStructure.moduleId
                    );
                  }),
                );

              if (lessonMovementDetected) {
                throw new BadRequestException(
                  RESPONSE_MESSAGES.ERROR.COURSE_TRACKING_STARTED_LESSON_MOVEMENT_NOT_ALLOWED,
                );
              }

              this.logger.log(
                `Course tracking detected for course ${courseId}. Allowing only reordering within modules.`,
              );
            }
          }

          // Update module ordering
          const moduleUpdatePromises = courseStructureDto.modules.map(
            (moduleStructure) => {
              return transactionalEntityManager.update(
                Module,
                { moduleId: moduleStructure.moduleId },
                {
                  ordering: moduleStructure.order,
                  updatedBy: userId,
                  updatedAt: new Date(),
                },
              );
            },
          );

          await Promise.all(moduleUpdatePromises);

          // Update lesson ordering and module assignments
          const lessonUpdatePromises = courseStructureDto.modules
            .filter((m) => m.lessons && m.lessons.length > 0)
            .flatMap((moduleStructure) =>
              moduleStructure.lessons!.map((lessonStructure) => {
                return transactionalEntityManager.update(
                  Lesson,
                  { lessonId: lessonStructure.lessonId },
                  {
                    moduleId: moduleStructure.moduleId,
                    ordering: lessonStructure.order,
                    updatedBy: userId,
                    updatedAt: new Date(),
                  },
                );
              }),
            );

          if (lessonUpdatePromises.length > 0) {
            await Promise.all(lessonUpdatePromises);
          }

          const operationType = hasCourseTracking
            ? 'reordering'
            : 'restructuring';
          this.logger.log(
            `Successfully ${operationType} course structure for course ${courseId} with ${modules.length} modules and ${requestLessonIds.length} lessons`,
          );
          return {
            success: true,
            message: RESPONSE_MESSAGES.COURSE_STRUCTURE_UPDATED,
          };
        },
      );

      // Handle cache operations after successful transaction
      await this.cacheService.invalidateCourse(
        courseId,
        tenantId,
        organisationId,
      );

      return result;
    } catch (error) {
      this.logger.error(
        `Error updating course structure for course ${courseId}: ${error.message}`,
        error.stack,
      );

      // Re-throw the error with appropriate context
      if (error instanceof BadRequestException) {
        throw error;
      } else if (error instanceof NotFoundException) {
        throw error;
      } else {
        throw new BadRequestException(
          `${RESPONSE_MESSAGES.ERROR.INVALID_STRUCTURE_DATA}: ${error.message}`,
        );
      }
    }
  }

  /**
   * Update the order of multiple courses in bulk
   */
  async updateCoursesOrder(
    bulkCourseOrderDto: BulkCourseOrderDto,
    userId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ success: boolean; message: string }> {
    this.logger.log(
      `Updating courses order: ${JSON.stringify(bulkCourseOrderDto)}`,
    );

    try {
      // Use Repository Manager transaction approach
      const result = await this.courseRepository.manager.transaction(
        async (transactionalEntityManager) => {
          // Extract all course IDs from the request
          const requestCourseIds = bulkCourseOrderDto.courses.map(
            (c) => c.courseId,
          );

          // Validate that all courses exist and belong to the tenant/organization
          const existingCourses = await transactionalEntityManager.find(
            Course,
            {
              where: {
                courseId: In(requestCourseIds),
                status: Not(CourseStatus.ARCHIVED),
                tenantId,
                organisationId,
              },
              select: ['courseId'],
            },
          );

          if (existingCourses.length !== requestCourseIds.length) {
            const existingCourseIds = existingCourses.map((c) => c.courseId);
            const missingCourseIds = requestCourseIds.filter(
              (id) => !existingCourseIds.includes(id),
            );
            throw new NotFoundException(
              `Some courses not found: ${missingCourseIds.join(', ')}`,
            );
          }

          // Check for duplicate course IDs in the request
          const uniqueCourseIds = new Set(requestCourseIds);
          if (uniqueCourseIds.size !== requestCourseIds.length) {
            throw new BadRequestException(
              'Duplicate course IDs found in the request',
            );
          }

          // Check for duplicate orders in the request
          const orders = bulkCourseOrderDto.courses.map((c) => c.order);
          const uniqueOrders = new Set(orders);
          if (uniqueOrders.size !== orders.length) {
            throw new BadRequestException(
              'Duplicate order values found in the request',
            );
          }

          // Update course ordering
          const courseUpdatePromises = bulkCourseOrderDto.courses.map(
            (courseOrder) => {
              return transactionalEntityManager.update(
                Course,
                { courseId: courseOrder.courseId },
                {
                  ordering: courseOrder.order,
                  updatedBy: userId,
                  updatedAt: new Date(),
                },
              );
            },
          );

          await Promise.all(courseUpdatePromises);

          this.logger.log(
            `Successfully updated order for ${bulkCourseOrderDto.courses.length} courses`,
          );
          return {
            success: true,
            message: RESPONSE_MESSAGES.COURSES_ORDER_UPDATED,
          };
        },
      );

      // Invalidate cache for all updated courses
      const courseIds = bulkCourseOrderDto.courses.map((c) => c.courseId);
      for (const courseId of courseIds) {
        await this.cacheService.invalidateCourse(
          courseId,
          tenantId,
          organisationId,
        );
        this.devRevSyncQueue?.enqueueCourse(courseId); // DevRev: ordering
      }

      return result;
    } catch (error) {
      this.logger.error(
        `Error updating courses order: ${error.message}`,
        error.stack,
      );

      // Re-throw the error with appropriate context
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        throw error;
      } else {
        throw new BadRequestException(
          `${RESPONSE_MESSAGES.ERROR.INVALID_STRUCTURE_DATA}: ${error.message}`,
        );
      }
    }
  }

  /**
   * Get next course, module or lesson based on ordering fields
   */
  async getNextCourseModuleLesson(
    nextIdFor: string,
    currentId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{
    success: boolean;
    data: {
      nextId: string;
      nextIdFor: string;
      isLast: boolean;
      nextTitle: string | null;
    };
  }> {
    try {
      this.logger.log(`Getting next ${nextIdFor} for ID: ${currentId}`);

      let nextId: string | null = null;
      let isLast = false;
      let nextTitle: string | null = null;

      switch (nextIdFor) {
        case 'course':
          const nextCourse = await this.getNextCourse(
            currentId,
            tenantId,
            organisationId,
          );
          if (nextCourse.nextCourse) {
            nextId = nextCourse.nextCourse?.courseId || null;
            isLast = nextCourse.isLast;
            nextTitle = nextCourse.nextCourse?.title || null;
            // Check if the next course is the last course
          }
          break;

        case 'module': {
          // OPTIMIZED: Fetch next module and current module details in parallel
          // This reduces sequential queries from 3 to 2
          const [nextModuleResult, currentModule] = await Promise.all([
            this.getNextModule(currentId, tenantId, organisationId),
            this.moduleRepository.findOne({
              where: { moduleId: currentId, tenantId, organisationId },
              select: ['courseId'],
            }),
          ]);

          if (nextModuleResult.nextModule) {
            nextId = nextModuleResult.nextModule.moduleId;
            isLast = nextModuleResult.isLast;
            nextTitle = nextModuleResult.nextModule?.title || null;
            // Check if the next module is the last module in the course
          } else {
            // If no next module exists, try to get the next course from the current module's course
            if (currentModule?.courseId) {
              const nextCourseResult = await this.getNextCourse(
                currentModule.courseId,
                tenantId,
                organisationId,
              );
              if (nextCourseResult.nextCourse) {
                nextId = nextCourseResult.nextCourse.courseId;
                isLast = nextCourseResult.isLast;
                nextTitle = nextCourseResult.nextCourse?.title || null;
                // Update nextIdFor to indicate we're returning a course instead of module
                nextIdFor = 'course';
                // Check if the next course is the last course
              }
            }
          }
          break;
        }

        case 'lesson': {
          // OPTIMIZED: Fetch next lesson and current lesson details in parallel
          // This reduces sequential queries from 4 to 2-3
          const [nextLessonResult, currentLesson] = await Promise.all([
            this.getNextLesson(currentId, tenantId, organisationId),
            this.lessonRepository.findOne({
              where: { lessonId: currentId, tenantId, organisationId },
              select: ['moduleId', 'courseId'],
            }),
          ]);

          if (nextLessonResult.nextLesson) {
            nextId = nextLessonResult.nextLesson.lessonId;
            isLast = nextLessonResult.isLast;
            nextTitle = nextLessonResult.nextLesson?.title || null;
            // Check if the next lesson is the last lesson in the module
          } else {
            // If no next lesson exists, try to get the next module from the current lesson's module
            if (currentLesson?.moduleId) {
              const nextModuleResult = await this.getNextModule(
                currentLesson.moduleId,
                tenantId,
                organisationId,
              );
              if (nextModuleResult.nextModule) {
                nextId = nextModuleResult.nextModule.moduleId;
                isLast = nextModuleResult.isLast;
                nextTitle = nextModuleResult.nextModule?.title || null;
                // Update nextIdFor to indicate we're returning a module instead of lesson
                nextIdFor = 'module';
                // Check if the next module is the last module
              } else {
                // If no next module exists, try to get the next course
                if (currentLesson.courseId) {
                  const nextCourseResult = await this.getNextCourse(
                    currentLesson.courseId,
                    tenantId,
                    organisationId,
                  );
                  if (nextCourseResult.nextCourse) {
                    nextId = nextCourseResult.nextCourse.courseId;
                    isLast = nextCourseResult.isLast;
                    nextTitle = nextCourseResult.nextCourse?.title || null;
                    // Update nextIdFor to indicate we're returning a course instead of lesson
                    nextIdFor = 'course';
                    // Check if the next course is the last course
                  } else {
                    isLast = true;
                  }
                }
              }
            }
          }
          break;
        }

        default:
          throw new BadRequestException(`Invalid nextIdFor: ${nextIdFor}`);
      }

      return {
        success: true,
        data: {
          nextId: nextId || '',
          nextIdFor,
          nextTitle,
          isLast,
        },
      };
    } catch (error) {
      this.logger.error(
        `Error getting next ${nextIdFor} for ID ${currentId}: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Get next course based on ordering and cohortId
   */
  private async getNextCourse(
    currentCourseId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ nextCourse: Course | null; isLast: boolean }> {
    // First get the current course to extract cohortId
    const currentCourse = await this.courseRepository.findOne({
      where: { courseId: currentCourseId, tenantId, organisationId },
      select: ['courseId', 'params', 'ordering', 'title'],
    });

    if (!currentCourse) {
      throw new NotFoundException(
        `Course with ID ${currentCourseId} not found`,
      );
    }

    const currentOrdering = currentCourse.ordering || 0;

    // Determine which grouping param (cohortId or pathwayId) scopes this course
    const groupingKey = currentCourse.params?.cohortId
      ? 'cohortId'
      : currentCourse.params?.pathwayId
        ? 'pathwayId'
        : null;
    const groupingValue = groupingKey ? currentCourse.params[groupingKey] : null;

    // Build query to find next course
    let query = this.courseRepository
      .createQueryBuilder('course')
      .select(['course.courseId', 'course.ordering', 'course.title'])
      .where('course.tenantId = :tenantId', { tenantId })
      .andWhere('course.organisationId = :organisationId', { organisationId })
      .andWhere('course.status = :status', { status: CourseStatus.PUBLISHED })
      .andWhere('course.ordering > :currentOrdering', { currentOrdering })
      .orderBy('course.ordering', 'ASC')
      .limit(2);

    // If cohortId or pathwayId exists, filter by whichever is present
    if (groupingKey) {
      query = query.andWhere(`course.params->>'${groupingKey}' = :groupingValue`, {
        groupingValue,
      });
    }

    const results = await query.getMany();

    const nextCourse = results[0] || null;
    const isLast = results.length <= 1; // If we got 1 or 0 results, the next course is the last

    return { nextCourse, isLast };
  }

  /**
   * Get next module based on ordering within the same course
   */
  private async getNextModule(
    currentModuleId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ nextModule: Module | null; isLast: boolean }> {
    // First get the current module to find its course and ordering
    const currentModule = await this.moduleRepository.findOne({
      where: { moduleId: currentModuleId, tenantId, organisationId },
      select: ['moduleId', 'courseId', 'ordering', 'title'],
    });

    if (!currentModule) {
      throw new NotFoundException(
        `Module with ID ${currentModuleId} not found`,
      );
    }

    const currentOrdering = currentModule.ordering || 0;

    // Build query to find next module
    const query = this.moduleRepository
      .createQueryBuilder('module')
      .select(['module.moduleId', 'module.ordering', 'module.title'])
      .where('module.courseId = :courseId', {
        courseId: currentModule.courseId,
      })
      .andWhere('module.tenantId = :tenantId', { tenantId })
      .andWhere('module.organisationId = :organisationId', { organisationId })
      .andWhere('module.status = :status', { status: ModuleStatus.PUBLISHED })
      .andWhere('module.ordering > :currentOrdering', { currentOrdering })
      .orderBy('module.ordering', 'ASC')
      .limit(2);

    const results = await query.getMany();

    const nextModule = results[0] || null;
    const isLast = results.length <= 1; // If we got 1 or 0 results, the next module is the last

    return { nextModule, isLast };
  }

  /**
   * Get next lesson based on ordering within the same module
   */
  private async getNextLesson(
    currentLessonId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{ nextLesson: Lesson | null; isLast: boolean }> {
    // First get the current lesson to find its module and ordering
    const currentLesson = await this.lessonRepository.findOne({
      where: { lessonId: currentLessonId, tenantId, organisationId },
      select: ['lessonId', 'moduleId', 'ordering', 'title'],
    });

    if (!currentLesson) {
      throw new NotFoundException(
        `Lesson with ID ${currentLessonId} not found`,
      );
    }

    const currentOrdering = currentLesson.ordering || 0;

    // Build query to find next lesson
    const query = this.lessonRepository
      .createQueryBuilder('lesson')
      .select(['lesson.lessonId', 'lesson.ordering', 'lesson.title'])
      .where('lesson.moduleId = :moduleId', {
        moduleId: currentLesson.moduleId,
      })
      .andWhere('lesson.tenantId = :tenantId', { tenantId })
      .andWhere('lesson.organisationId = :organisationId', { organisationId })
      .andWhere('lesson.status = :status', { status: LessonStatus.PUBLISHED })
      .andWhere('lesson.ordering > :currentOrdering', { currentOrdering })
      .orderBy('lesson.ordering', 'ASC')
      .limit(2);

    const results = await query.getMany();

    const nextLesson = results[0] || null;
    const isLast = results.length <= 1; // If we got 1 or 0 results, the next lesson is the last

    return { nextLesson, isLast };
  }

  /**
   * Fetch event data from event service for lessons with event format
   * HACK - Aspire-Leader Project
   */
  private async fetchEventData(
    eventIds: string[],
    userId: string,
    authorizationToken?: string,
  ): Promise<Map<string, any>> {
    if (!eventIds || eventIds.length === 0) {
      return new Map();
    }

    try {
      const eventServiceUrl =
        this.configService.get<string>('EVENT_SERVICE_URL');
      if (!eventServiceUrl) {
        this.logger.warn(
          'EVENT_SERVICE_URL not configured, skipping event data fetch',
        );
        return new Map();
      }

      // Validate URL format
      try {
        new URL(eventServiceUrl);
      } catch (urlError) {
        this.logger.error(
          `Invalid EVENT_SERVICE_URL format: ${eventServiceUrl}`,
        );
        return new Map();
      }

      const url = `${eventServiceUrl}/event-service/attendees/v1/search`;
      const requestBody = {
        userId: userId,
        eventIds: eventIds,
        offset: 0,
        limit: 100,
      };

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      if (authorizationToken) {
        headers['Authorization'] = `Bearer ${authorizationToken}`;
      }

      const response = await axios.post(url, requestBody, {
        headers,
      });

      if (
        response.data &&
        response.data.result &&
        response.data.result.attendees
      ) {
        const eventDataMap = new Map();
        response.data.result.attendees.forEach((attendee: any) => {
          if (attendee.eventId) {
            eventDataMap.set(attendee.eventId, attendee);
          }
        });
        return eventDataMap;
      }

      return new Map();
    } catch (error) {
      if (axios.isAxiosError(error)) {
        // Log timeout errors separately for monitoring
        if (
          error.code === 'ECONNABORTED' ||
          error.message.includes('timeout')
        ) {
          this.logger.warn(
            `Event service API timeout for ${eventIds.length} events`,
            {
              url: error.config?.url,
              timeout: error.config?.timeout,
            },
          );
        } else {
          this.logger.error(
            `Event service API error: ${error.response?.status} - ${error.response?.statusText}`,
            {
              url: error.config?.url,
              method: error.config?.method,
              status: error.response?.status,
              statusText: error.response?.statusText,
              data: error.response?.data,
            },
          );
        }
      } else {
        this.logger.error(
          `Failed to fetch event data: ${error.message}`,
          error.stack,
        );
      }
      // Return empty map on error to not break the main flow
      return new Map();
    }
  }

  /**
   * Get lesson counts (video, document, total) for multiple courses
   * OPTIMIZED: Direct database query instead of fetching hierarchy
   *
   * @param courseIds - Array of course IDs to get counts for
   * @param tenantId - Tenant ID
   * @param organisationId - Organisation ID
   * @returns Map of courseId to { videoCount, resourceCount, totalItems }
   */
  async getLessonCountsByCourseIds(
    courseIds: string[],
    tenantId: string,
    organisationId: string,
  ): Promise<
    Map<
      string,
      { videoCount: number; resourceCount: number; totalItems: number }
    >
  > {
    if (courseIds.length === 0) {
      return new Map();
    }

    // OPTIMIZED: Single query to get all counts grouped by courseId and format
    const lessonCounts = await this.lessonRepository
      .createQueryBuilder('lesson')
      .select('lesson.courseId', 'courseId')
      .addSelect('lesson.format', 'format')
      .addSelect('COUNT(*)', 'count')
      .where('lesson.courseId IN (:...courseIds)', { courseIds })
      .andWhere('lesson.tenantId = :tenantId', { tenantId })
      .andWhere('lesson.organisationId = :organisationId', { organisationId })
      .andWhere('lesson.status = :status', { status: LessonStatus.PUBLISHED })
      .andWhere('lesson.parentId IS NULL') // Only count parent lessons, exclude child lessons
      .groupBy('lesson.courseId')
      .addGroupBy('lesson.format')
      .getRawMany();

    // Build result map
    const countsMap = new Map<
      string,
      { videoCount: number; resourceCount: number; totalItems: number }
    >();

    // Initialize all courseIds with zero counts
    courseIds.forEach((courseId) => {
      countsMap.set(courseId, {
        videoCount: 0,
        resourceCount: 0,
        totalItems: 0,
      });
    });

    // Aggregate counts by courseId
    lessonCounts.forEach((row) => {
      const courseId = row.courseId;
      const format = row.format;
      const count = Number.parseInt(row.count, 10);

      const counts = countsMap.get(courseId) || {
        videoCount: 0,
        resourceCount: 0,
        totalItems: 0,
      };

      // Count total items (all published lessons)
      counts.totalItems += count;

      // Count videos
      if (format === LessonFormat.VIDEO) {
        counts.videoCount += count;
      }

      // Count resources (documents)
      if (format === LessonFormat.DOCUMENT) {
        counts.resourceCount += count;
      }

      countsMap.set(courseId, counts);
    });

    return countsMap;
  }

  /**
   * Get lesson counts (video, document, total) for a single course
   * OPTIMIZED: Direct database query instead of fetching hierarchy
   *
   * @param courseId - Course ID to get counts for
   * @param tenantId - Tenant ID
   * @param organisationId - Organisation ID
   * @returns { videoCount, resourceCount, totalItems }
   */
  async getLessonCountsByCourseId(
    courseId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<{
    videoCount: number;
    resourceCount: number;
    totalItems: number;
  }> {
    const countsMap = await this.getLessonCountsByCourseIds(
      [courseId],
      tenantId,
      organisationId,
    );
    return (
      countsMap.get(courseId) || {
        videoCount: 0,
        resourceCount: 0,
        totalItems: 0,
      }
    );
  }
}
