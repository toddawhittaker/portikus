// Fixed people and courses. The `sub` values never change, so a repeated launch finds the same user.

export const ROLE_URIS = {
	Instructor: "http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor",
	TeachingAssistant:
		"http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant",
	Learner: "http://purl.imsglobal.org/vocab/lis/v2/membership#Learner",
	Administrator:
		"http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator",
} as const;

export type RoleName = keyof typeof ROLE_URIS;
export const ROLE_NAMES = Object.keys(ROLE_URIS) as RoleName[];

export interface Person {
	key: string;
	sub: string;
	givenName: string;
	familyName: string;
	email: string;
	role: RoleName;
	/** Sent as the `preferred_username` claim. */
	preferredUsername?: string;
	/** Sent as the custom claim `username`, the way Moodle and Canvas can. */
	customUsername?: string;
}

export interface Course {
	key: string;
	id: string;
	label: string;
	title: string;
}

export const PEOPLE: readonly Person[] = [
	{
		key: "ivy",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1001",
		givenName: "Ivy",
		familyName: "Instructor",
		email: "ivy@mock-lms.test",
		role: "Instructor",
	},
	{
		key: "tom",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1002",
		givenName: "Tom",
		familyName: "Assistant",
		email: "tom@mock-lms.test",
		role: "TeachingAssistant",
	},
	{
		key: "sam",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1003",
		givenName: "Sam",
		familyName: "Student",
		email: "sam@mock-lms.test",
		role: "Learner",
		customUsername: "sam.student",
	},
	{
		key: "lee",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1004",
		givenName: "Lee",
		familyName: "Learner",
		email: "lee@mock-lms.test",
		role: "Learner",
		preferredUsername: "lee",
	},
	{
		key: "ada",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1005",
		givenName: "Ada",
		familyName: "Admin",
		email: "ada@mock-lms.test",
		role: "Administrator",
	},
	{
		key: "rex",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1601",
		givenName: "Rex",
		familyName: "Remover",
		email: "rex@mock-lms.test",
		role: "Instructor",
	},
	{
		key: "una",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1602",
		givenName: "Una",
		familyName: "Unenrolled",
		email: "una@mock-lms.test",
		role: "Learner",
	},
	// Teaches only CS 330, the roster sync spec's own course.
	{
		key: "roy",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1701",
		givenName: "Roy",
		familyName: "Rostersync",
		email: "roy@mock-lms.test",
		role: "Instructor",
	},
	// Closing a course: only the course-close spec launches these three,
	// because closing CS 360 changes what its students can reach.
	{
		key: "cora",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1801",
		givenName: "Cora",
		familyName: "Closer",
		email: "cora@mock-lms.test",
		role: "Instructor",
	},
	{
		key: "cleo",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1802",
		givenName: "Cleo",
		familyName: "Closed",
		email: "cleo@mock-lms.test",
		role: "Learner",
	},
	{
		key: "otto",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1803",
		givenName: "Otto",
		familyName: "Open",
		email: "otto@mock-lms.test",
		role: "Learner",
	},
	// Linking tests only: a link changes where every launch
	// of a person lands, so no other spec may launch these two.
	{
		key: "lin",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1006",
		givenName: "Lin",
		familyName: "Linker",
		email: "lin@mock-lms.test",
		role: "Learner",
	},
	{
		key: "max",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1007",
		givenName: "Max",
		familyName: "Linker",
		email: "max@mock-lms.test",
		role: "Learner",
	},
	// Administrator linking only: the admin links and unlinks this account.
	{
		key: "kit",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a1008",
		givenName: "Kit",
		familyName: "Joiner",
		email: "kit@mock-lms.test",
		role: "Learner",
	},
];

// On a course roster but never able to launch: Portikus knows them only from the roster service.
const ROSTER_ONLY: readonly Person[] = [
	{
		key: "ros",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a2001",
		givenName: "Rosa",
		familyName: "Rosterly",
		email: "rosa@mock-lms.test",
		role: "Learner",
	},
	{
		key: "ned",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a2002",
		givenName: "Ned",
		familyName: "Notyet",
		email: "ned@mock-lms.test",
		role: "Learner",
	},
	// Tests drop this person from the roster and expect the drop to show up.
	{
		key: "dro",
		sub: "5d0c1c7e-1f7a-4c1e-9a51-0b8e6f3a2003",
		givenName: "Drew",
		familyName: "Dropme",
		email: "drew@mock-lms.test",
		role: "Learner",
	},
];

/**
 * The people on each course roster when the mock starts. Everyone a test
 * launches into a course is on its roster, because opening the Course page
 * syncs and a sync drops anyone the roster lacks.
 */
export const INITIAL_ROSTERS: Record<string, readonly string[]> = {
	cs101: ["ivy", "tom", "sam", "lee", "ada", "lin", "max", "ros", "ned", "dro"],
	cs240: ["ivy", "sam", "tom"],
	cs330: ["roy", "lee", "ros", "ned"],
	cs350: ["ivy", "rex", "una"],
	cs360: ["cora", "cleo", "otto"],
	cs370: ["cora", "otto"],
};

export const COURSES: readonly Course[] = [
	{
		key: "cs101",
		id: "mock-course-cs101",
		label: "CS 101",
		title: "CS 101 Intro to Programming",
	},
	{
		key: "cs240",
		id: "mock-course-cs240",
		label: "CS 240",
		title: "CS 240 Data Structures",
	},
	{
		key: "cs330",
		id: "mock-course-cs330",
		label: "CS 330",
		title: "CS 330 Operating Systems",
	},
	{
		key: "cs350",
		id: "mock-course-cs350",
		label: "CS 350",
		title: "CS 350 Software Engineering",
	},
	{
		key: "cs360",
		id: "mock-course-cs360",
		label: "CS 360",
		title: "CS 360 Capstone",
	},
	{
		key: "cs370",
		id: "mock-course-cs370",
		label: "CS 370",
		title: "CS 370 Compilers",
	},
];

export const CLIENT_ID = "portikus-mock";
export const DEPLOYMENT_ID = "mock-deployment-1";

export function findPerson(key: string): Person | undefined {
	return PEOPLE.find((p) => p.key === key);
}

export function findCourse(key: string): Course | undefined {
	return COURSES.find((c) => c.key === key);
}

export function isRoleName(value: string): value is RoleName {
	return (ROLE_NAMES as string[]).includes(value);
}

/** Anyone who can be on a roster: launchable people and roster-only people. */
export function findRosterPerson(key: string): Person | undefined {
	return findPerson(key) ?? ROSTER_ONLY.find((p) => p.key === key);
}
