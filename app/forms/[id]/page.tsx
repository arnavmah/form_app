/**
 * Dynamic Form Page
 * 
 * Displays and handles submission of a specific assessment form.
 * Route: /forms/[id]
 */

'use client';

import React, { useState, useEffect, use, useMemo, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormRenderer } from '@/components/FormRenderer';
import { OfflineStatus } from '@/components/OfflineStatus';
import { getCachedForm, type FormData } from '@/lib/db';
import { initSyncListeners, isOnline, triggerSync, checkActualConnectivity } from '@/lib/sync';
import { getTeacherSession, isLeadOrPMRole } from '@/lib/auth';

interface PageProps {
    params: Promise<{ id: string }>;
}

function FormPageContent({ params }: PageProps) {
    const { id } = use(params);
    const router = useRouter();
    const searchParams = useSearchParams();
    const [selectedLanguage, setSelectedLanguage] = useState<string>(
        () => searchParams?.get('lang') || 'English'
    );

    const [rawFormData, setRawFormData] = useState<FormData | null>(null);
    const [formData, setFormData] = useState<FormData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [isRestricted, setIsRestricted] = useState(false);
    const [submissionResult, setSubmissionResult] = useState<{
        success: boolean;
        id: string | number;
        isOffline: boolean;
    } | null>(null);
    const [attemptKey, setAttemptKey] = useState(0);
    const [showLanguagePicker, setShowLanguagePicker] = useState(false);

    // Collect all available languages for this assessment
    const availableLanguages = useMemo(() => {
        const langs = new Set<string>();
        langs.add(rawFormData?.language || 'English');
        if (rawFormData?.languages) {
            rawFormData.languages.forEach((l) => {
                if (l) langs.add(l);
            });
        }
        rawFormData?.sections.forEach((s) => {
            if (s.translations) Object.keys(s.translations).forEach((l) => langs.add(l));
            s.questions.forEach((q) => {
                if (q.translations) Object.keys(q.translations).forEach((l) => langs.add(l));
                q.options.forEach((o) => {
                    if (o.translations) Object.keys(o.translations).forEach((l) => langs.add(l));
                });
            });
        });
        if (selectedLanguage) langs.add(selectedLanguage);
        return Array.from(langs);
    }, [rawFormData, selectedLanguage]);

    // Initialize sync listeners on mount
    useEffect(() => {
        initSyncListeners();

        // Trigger initial sync to cache schools
        if (isOnline()) {
            triggerSync().catch(console.error);
        }
    }, []);

    // Apply translations whenever rawFormData or selectedLanguage changes
    useEffect(() => {
        if (!rawFormData) {
            setFormData(null);
            return;
        }

        if (!selectedLanguage || selectedLanguage === 'English') {
            setFormData(rawFormData);
            return;
        }

        const translated: FormData = {
            ...rawFormData,
            sections: rawFormData.sections.map((section) => {
                const secTrans = section.translations?.[selectedLanguage];
                return {
                    ...section,
                    section_title: secTrans?.section_title || section.section_title,
                    section_instructions: secTrans?.section_instructions !== undefined 
                        ? secTrans.section_instructions 
                        : section.section_instructions,
                    questions: section.questions.map((q) => {
                        const qTrans = q.translations?.[selectedLanguage];
                        return {
                            ...q,
                            question_text: qTrans?.question_text || q.question_text,
                            options: q.options.map((opt) => {
                                const optTrans = opt.translations?.[selectedLanguage];
                                return {
                                    ...opt,
                                    option_text: optTrans?.option_text || opt.option_text
                                };
                            })
                        };
                    })
                };
            })
        };
        setFormData(translated);
    }, [rawFormData, selectedLanguage]);

    // Fetch form data — cache-first strategy
    useEffect(() => {
        async function loadForm() {
            setLoading(true);
            setError(null);

            // Check role restriction: Lead & PM roles cannot open/submit assessments
            const session = await getTeacherSession();
            if (session && isLeadOrPMRole(session.role)) {
                setIsRestricted(true);
                setLoading(false);
                return;
            }

            const assessmentId = parseInt(id, 10);
            if (isNaN(assessmentId)) {
                setError('Invalid form ID');
                setLoading(false);
                return;
            }

            try {
                // Step 1: Try cache immediately (no network wait)
                const cached = await getCachedForm(assessmentId);

                if (cached) {
                    // Show cached form instantly
                    setRawFormData(cached.formData);
                    setLoading(false);

                    // Background refresh: fetch from API if online, update cache silently
                    checkActualConnectivity().then(async (online) => {
                        if (!online) return;
                        try {
                            const response = await fetch(`/api/forms/${assessmentId}`);
                            if (response.ok) {
                                const data = await response.json();
                                setRawFormData(data);
                                // Update cache in background
                                const { cacheForm } = await import('@/lib/db');
                                cacheForm(data).catch(console.error);
                            }
                        } catch {
                            // Ignore — we already have the cached version showing
                        }
                    });
                    return;
                }

                // Step 2: No cache — must fetch from network
                const online = await checkActualConnectivity();

                if (online) {
                    const response = await fetch(`/api/forms/${assessmentId}`);

                    if (response.ok) {
                        const data = await response.json();
                        setRawFormData(data);
                    } else if (response.status === 404) {
                        setError('Form not found');
                    } else {
                        const data = await response.json().catch(() => null);
                        setError(data?.error || `Failed to load form (${response.status}). Please try again.`);
                    }
                } else {
                    setError('Form not available offline. Please save it for offline use while online.');
                }
            } catch (err) {
                console.error('Error loading form:', err);
                setError('Failed to load form. Please try again.');
            } finally {
                setLoading(false);
            }
        }

        loadForm();
    }, [id]);

    // Handle form completion
    const handleComplete = (submissionId: number | string) => {
        const isOffline = String(submissionId).startsWith('offline-');
        setSubmissionResult({
            success: true,
            id: submissionId,
            isOffline
        });
    };

    // Handle submitting another assessment
    const handleSubmitAnother = () => {
        setShowLanguagePicker(false);
        setSubmissionResult(null);
        setAttemptKey((prev) => prev + 1);
    };

    // Handle changing language mid-assessment without losing progress
    const handleLanguageChange = (newLang: string) => {
        setSelectedLanguage(newLang);
        if (typeof window !== 'undefined') {
            const url = new URL(window.location.href);
            url.searchParams.set('lang', newLang);
            window.history.replaceState(null, '', url.toString());
        }
    };

    // Loading state
    if (loading) {
        return (
            <div className="page-container">
                <OfflineStatus />
                <div className="loading-container">
                    <div className="loading-spinner" />
                    <p>Loading form...</p>
                </div>
            </div>
        );
    }

    // Restricted role state (Lead & PM cannot open/submit assessments)
    if (isRestricted) {
        return (
            <div className="page-container">
                <OfflineStatus />
                <div className="error-page" style={{ maxWidth: '520px', margin: '40px auto', padding: '32px 24px', textAlign: 'center' }}>
                    <h1 className="flex items-center justify-center gap-2 text-warning" style={{ fontSize: '22px', fontWeight: 700, marginBottom: '16px' }}>
                        <span className="material-symbols-rounded text-3xl" style={{ color: '#d97706' }}>block</span>
                        Assessment Access Restricted
                    </h1>
                    <p className="error-message" style={{ fontSize: '15px', color: '#4b5563', lineHeight: 1.5, marginBottom: '24px' }}>
                        Lead and Program Manager roles cannot open or submit assessments. Only Teacher accounts can open and submit assessments.
                    </p>
                    <div style={{ display: 'flex', gap: '12px', justifyContent: 'center' }}>
                        <button onClick={() => router.push('/grading')} className="submit-button primary flex items-center justify-center gap-2">
                            <span className="material-symbols-rounded">edit_note</span>
                            Go to Grading Dashboard
                        </button>
                        <button onClick={() => router.push('/')} className="back-button flex items-center justify-center gap-2">
                            <span className="material-symbols-rounded">home</span>
                            Home
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // Error state
    if (error) {
        return (
            <div className="page-container">
                <OfflineStatus />
                <div className="error-page">
                    <h1 className="flex items-center justify-center gap-2 text-error">
                        <span className="material-symbols-rounded text-3xl">error</span>
                        Error
                    </h1>
                    <p className="error-message">{error}</p>
                    <button onClick={() => router.push('/')} className="back-button flex items-center justify-center gap-2">
                        <span className="material-symbols-rounded">arrow_back</span>
                        Back to Home
                    </button>
                </div>
            </div>
        );
    }

    // Submission complete state
    if (submissionResult) {
        return (
            <div className="page-container">
                <OfflineStatus />
                <div className="completion-container">
                    <div className="completion-card">
                        <h1 className="completion-title flex items-center justify-center gap-2">
                            <span className="material-symbols-rounded text-success text-3xl">check_circle</span>
                            Assessment Submitted!
                        </h1>

                        {submissionResult.isOffline ? (
                            <>
                                <p className="completion-message">
                                    Your submission has been saved locally and will be synced when you&apos;re back online.
                                </p>
                                <p className="completion-id">
                                    Local ID: {submissionResult.id}
                                </p>
                            </>
                        ) : (
                            <>
                                <p className="completion-message">
                                    Your submission has been recorded successfully.
                                </p>
                                <p className="completion-id">
                                    Submission ID: #{submissionResult.id}
                                </p>
                            </>
                        )}

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
                            <button
                                onClick={handleSubmitAnother}
                                className="submit-button primary flex items-center justify-center gap-2"
                                style={{ width: '100%' }}
                            >
                                <span className="material-symbols-rounded" style={{ fontSize: '18px' }}>replay</span>
                                Start Same Assessment ({selectedLanguage})
                            </button>

                            <button
                                onClick={() => setShowLanguagePicker((prev) => !prev)}
                                disabled={availableLanguages.length <= 1}
                                className="nav-button secondary flex items-center justify-center gap-2"
                                style={{
                                    width: '100%',
                                    minHeight: '44px',
                                    opacity: availableLanguages.length <= 1 ? 0.5 : 1,
                                    cursor: availableLanguages.length <= 1 ? 'not-allowed' : 'pointer'
                                }}
                                title={availableLanguages.length <= 1 ? 'No other languages available for this assessment' : 'Choose a language and start the same assessment'}
                            >
                                <span className="material-symbols-rounded" style={{ fontSize: '18px' }}>translate</span>
                                Change Language &amp; Start Same Assessment
                            </button>

                            {showLanguagePicker && availableLanguages.length > 1 && (
                                <div
                                    style={{
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        gap: '8px',
                                        justifyContent: 'center',
                                        padding: '12px',
                                        borderRadius: '8px',
                                        background: 'var(--color-bg, #f8fafc)',
                                        border: '1px solid var(--color-border, #e2e8f0)'
                                    }}
                                >
                                    {availableLanguages.map((lang) => (
                                        <button
                                            key={lang}
                                            onClick={() => {
                                                handleLanguageChange(lang);
                                                handleSubmitAnother();
                                            }}
                                            className={lang === selectedLanguage ? 'submit-button primary' : 'nav-button secondary'}
                                            style={{
                                                padding: '6px 14px',
                                                fontSize: '13px',
                                                borderRadius: '999px',
                                                minHeight: '34px'
                                            }}
                                        >
                                            {lang}
                                        </button>
                                    ))}
                                </div>
                            )}

                            <button
                                onClick={() => router.push('/')}
                                className="back-button flex items-center justify-center gap-2"
                                style={{ width: '100%', minHeight: '44px' }}
                            >
                                <span className="material-symbols-rounded" style={{ fontSize: '18px' }}>home</span>
                                Submit Other Assessment (Home)
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    // Form rendering
    if (!formData) {
        return null;
    }

    return (
        <div className="page-container">
            <OfflineStatus />
            <FormRenderer
                key={attemptKey}
                formData={formData}
                rawFormData={rawFormData!}
                selectedLanguage={selectedLanguage}
                availableLanguages={availableLanguages}
                onLanguageChange={handleLanguageChange}
                onComplete={handleComplete}
            />
        </div>
    );
}

export default function FormPage(props: PageProps) {
    return (
        <Suspense fallback={
            <div className="page-container">
                <div className="loading-container">
                    <div className="loading-spinner" />
                    <p>Loading form...</p>
                </div>
            </div>
        }>
            <FormPageContent {...props} />
        </Suspense>
    );
}
